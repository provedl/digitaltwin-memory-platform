// Qdrant 投影 — 第 6/10 节决策3。向量库是派生只读索引，可从主库整库重建。
// reindex：从主库取资产 payload → 算 embedding → upsert 到 Qdrant。
import { QdrantClient } from "@qdrant/js-client-rest";
import { pool } from "../db/pool.js";

const COLLECTION = process.env.QDRANT_COLLECTION ?? "digitaltwin_assets";
const VECTOR_SIZE = Number(process.env.EMBED_DIM ?? 1536);

const qdrant = new QdrantClient({
  url: process.env.QDRANT_URL ?? "http://localhost:6333",
  checkCompatibility: false, // 跳过 client/server 次版本号强校验，避免无害告警
});

let collectionVerified = false;

// 占位 embedding：真实环境替换为 embedding 模型调用。
// 保持确定性便于测试；向量库非 SoT，算法可随时替换后整库 reindex。
function embed(text: string): number[] {
  const v = new Array<number>(VECTOR_SIZE).fill(0);
  for (let i = 0; i < text.length; i++) {
    const idx = i % VECTOR_SIZE;
    v[idx] = (v[idx] ?? 0) + text.charCodeAt(i) / 255;
  }
  return v;
}

function textOf(assetType: string, payload: Record<string, unknown>): string {
  switch (assetType) {
    case "memory":
      return String(payload.content ?? "");
    case "knowledge":
      return `${payload.title ?? ""}\n${payload.body ?? ""}`;
    case "experience":
      return [payload.summary, payload.detail, payload.reflection, payload.feedback]
        .filter(Boolean)
        .join("\n");
    case "skill":
      return `${payload.name ?? ""}\n${payload.spec ?? ""}`;
    default:
      return JSON.stringify(payload);
  }
}

export async function ensureCollection(opts: { recreate?: boolean } = {}): Promise<void> {
  if (collectionVerified && !opts.recreate) return;

  const exists = await qdrant.collectionExists(COLLECTION);
  if (exists.exists && opts.recreate) {
    await qdrant.deleteCollection(COLLECTION);
    await qdrant.createCollection(COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: "Cosine" },
    });
    collectionVerified = true;
    return;
  }

  if (!exists.exists) {
    await qdrant.createCollection(COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: "Cosine" },
    });
    collectionVerified = true;
    return;
  }

  // 校验已有 collection 的向量维度，避免切换 EMBED_DIM 后静默写入报错
  const info = await qdrant.getCollection(COLLECTION);
  const existingSize = (info.config?.params?.vectors as { size?: number } | undefined)?.size;
  if (typeof existingSize === "number" && existingSize !== VECTOR_SIZE) {
    throw new Error(
      `Qdrant collection '${COLLECTION}' dimension mismatch: existing=${existingSize}, EMBED_DIM=${VECTOR_SIZE}. Run 'npm run db:reindex' to rebuild.`,
    );
  }
  collectionVerified = true;
}

export async function reindexAsset(twinId: string, assetId: string): Promise<void> {
  const { rows } = await pool.query<{
    asset_id: string;
    asset_type: string;
    status: string;
    payload: Record<string, unknown>;
  }>(`SELECT asset_id, asset_type, status, payload FROM assets WHERE asset_id=$1`, [assetId]);
  const row = rows[0];
  if (!row) return;

  await ensureCollection();

  // 归档/替代的资产从向量索引移除，避免语义检索命中死资产
  if (row.status !== "active") {
    await qdrant.delete(COLLECTION, { points: [assetId] });
    return;
  }

  const text = textOf(row.asset_type, row.payload);
  await qdrant.upsert(COLLECTION, {
    points: [
      {
        id: assetId,
        vector: embed(text),
        payload: { twin_id: twinId, asset_type: row.asset_type },
      },
    ],
  });
}

// 从 PostgreSQL 唯一事实源整库重建 Qdrant 派生索引（支持切换 embedding 模型/维度后一键恢复）
export async function rebuildAllIndex(batchSize = 100): Promise<{ indexed: number }> {
  await ensureCollection({ recreate: true });
  let offset = 0;
  let indexed = 0;
  for (;;) {
    const { rows } = await pool.query<{
      asset_id: string;
      twin_id: string;
      asset_type: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT asset_id, twin_id, asset_type, payload
         FROM assets
        WHERE status='active'
        ORDER BY created_at ASC, asset_id ASC
        LIMIT $1 OFFSET $2`,
      [batchSize, offset],
    );
    if (rows.length === 0) break;

    const points = rows.map((row) => ({
      id: row.asset_id,
      vector: embed(textOf(row.asset_type, row.payload)),
      payload: { twin_id: row.twin_id, asset_type: row.asset_type },
    }));
    await qdrant.upsert(COLLECTION, { points });

    indexed += rows.length;
    offset += rows.length;
  }
  return { indexed };
}

// 语义检索：按 twin（+可选单类型或多可读类型）过滤，返回命中的 asset_id 与分数。
// 向量库只存索引，真正内容仍回主库读（保证单一 SoT）。
export async function semanticSearch(
  twinId: string,
  query: string,
  opts: { assetType?: string; assetTypes?: string[]; limit?: number } = {},
): Promise<Array<{ asset_id: string; score: number }>> {
  if (opts.assetTypes && opts.assetTypes.length === 0) return [];
  await ensureCollection();
  const must: Array<Record<string, unknown>> = [
    { key: "twin_id", match: { value: twinId } },
  ];
  if (opts.assetType) {
    must.push({ key: "asset_type", match: { value: opts.assetType } });
  } else if (opts.assetTypes) {
    must.push({ key: "asset_type", match: { any: opts.assetTypes } });
  }
  const res = await qdrant.search(COLLECTION, {
    vector: embed(query),
    filter: { must },
    limit: Math.min(opts.limit ?? 10, 100),
    with_payload: false,
  });
  return res.map((p) => ({ asset_id: String(p.id), score: p.score }));
}
