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
      return `${payload.summary ?? ""}\n${payload.detail ?? ""}`;
    case "skill":
      return `${payload.name ?? ""}\n${payload.spec ?? ""}`;
    default:
      return JSON.stringify(payload);
  }
}

export async function ensureCollection(): Promise<void> {
  const exists = await qdrant.collectionExists(COLLECTION);
  if (!exists.exists) {
    await qdrant.createCollection(COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: "Cosine" },
    });
  }
}

export async function reindexAsset(twinId: string, assetId: string): Promise<void> {
  const { rows } = await pool.query(
    `SELECT asset_id, asset_type, status, payload FROM assets WHERE asset_id=$1`,
    [assetId],
  );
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

// 语义检索：按 twin（+可选类型）过滤，返回命中的 asset_id 与分数。
// 向量库只存索引，真正内容仍回主库读（保证单一 SoT）。
export async function semanticSearch(
  twinId: string,
  query: string,
  opts: { assetType?: string; limit?: number } = {},
): Promise<Array<{ asset_id: string; score: number }>> {
  await ensureCollection();
  const must: Array<Record<string, unknown>> = [
    { key: "twin_id", match: { value: twinId } },
  ];
  if (opts.assetType) must.push({ key: "asset_type", match: { value: opts.assetType } });
  const res = await qdrant.search(COLLECTION, {
    vector: embed(query),
    filter: { must },
    limit: Math.min(opts.limit ?? 10, 100),
    with_payload: false,
  });
  return res.map((p) => ({ asset_id: String(p.id), score: p.score }));
}
