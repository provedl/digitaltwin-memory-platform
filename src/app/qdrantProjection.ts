// Qdrant 投影 — 第 6/10 节决策3。向量库是派生只读索引，可从主库整库重建。
// reindex：从主库取资产 payload → 算 embedding → upsert 到 Qdrant。
// 直接使用 node:http 访问 Qdrant REST API，避免 npm undici 污染 Node 24 全局 fetch dispatcher。
import { request as httpRequest } from "node:http";
import { pool } from "../db/pool.js";

const COLLECTION = process.env.QDRANT_COLLECTION ?? "digitaltwin_assets";
const VECTOR_SIZE = Number(process.env.EMBED_DIM ?? 1024);
const QDRANT_URL = process.env.QDRANT_URL ?? "http://localhost:6333";
const OLLAMA_URL = process.env.OLLAMA_URL ?? "http://localhost:11434";
const OLLAMA_EMBED_MODEL = process.env.OLLAMA_EMBED_MODEL ?? "bge-m3";

let collectionVerified = false;

// node:http JSON request helper（避免使用任何 npm undici）
function httpJson(method: string, baseUrl: string, path: string, body?: unknown): Promise<{ status: number; data: unknown }> {
  const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port) || 6333,
        path: url.pathname + url.search,
        method,
        headers: {
          Accept: "application/json",
          ...(bodyStr ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyStr) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString();
            const data = text ? JSON.parse(text) : null;
            resolve({ status: res.statusCode ?? 0, data });
          } catch (e) {
            reject(e);
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// 调用本地 Ollama 生成 embedding（bge-m3，1024 维）。
function embed(text: string): Promise<number[]> {
  const body = JSON.stringify({ model: OLLAMA_EMBED_MODEL, input: text });
  const url = new URL("/api/embed", OLLAMA_URL);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port) || 11434,
        path: url.pathname,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString()) as { embeddings?: number[][] };
            const vec = data.embeddings?.[0];
            if (!vec) return reject(new Error("Ollama returned empty embeddings"));
            resolve(vec);
          } catch (e) {
            reject(e);
          }
        });
        res.on("error", reject);
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error("Ollama embed failed: " + String(res.statusCode)));
        }
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function textOf(assetType: string, payload: Record<string, unknown>): string {
  switch (assetType) {
    case "memory":
      return String(payload.content ?? "");
    case "knowledge":
      return (payload.title ?? "") + "\n" + (payload.body ?? "");
    case "experience":
      return [payload.summary, payload.detail, payload.reflection, payload.feedback]
        .filter(Boolean)
        .join("\n");
    case "skill":
      return (payload.name ?? "") + "\n" + (payload.spec ?? "");
    default:
      return JSON.stringify(payload);
  }
}

export async function ensureCollection(opts: { recreate?: boolean } = {}): Promise<void> {
  if (collectionVerified && !opts.recreate) return;

  // 检查 collection 是否存在
  const existsRes = await httpJson("GET", QDRANT_URL, "/collections/" + COLLECTION);

  if (existsRes.status === 200 && opts.recreate) {
    // 删除并重建
    await httpJson("DELETE", QDRANT_URL, "/collections/" + COLLECTION);
    await httpJson("PUT", QDRANT_URL, "/collections/" + COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: "Cosine" },
    });
    collectionVerified = true;
    return;
  }

  if (existsRes.status === 404) {
    // 创建
    await httpJson("PUT", QDRANT_URL, "/collections/" + COLLECTION, {
      vectors: { size: VECTOR_SIZE, distance: "Cosine" },
    });
    collectionVerified = true;
    return;
  }

  if (existsRes.status === 200) {
    // 校验维度
    const info = existsRes.data as { result?: { config?: { params?: { vectors?: { size?: number } } } } };
    const existingSize = info.result?.config?.params?.vectors?.size;
    if (typeof existingSize === "number" && existingSize !== VECTOR_SIZE) {
      throw new Error(
        "Qdrant collection '" + COLLECTION + "' dimension mismatch: existing=" + existingSize + ", EMBED_DIM=" + VECTOR_SIZE + ". Run 'npm run db:reindex' to rebuild.",
      );
    }
    collectionVerified = true;
    return;
  }

  throw new Error("ensureCollection failed with status " + existsRes.status);
}

export async function reindexAsset(twinId: string, assetId: string): Promise<void> {
  const { rows } = await pool.query<{
    asset_id: string;
    asset_type: string;
    status: string;
    payload: Record<string, unknown>;
  }>("SELECT asset_id, asset_type, status, payload FROM assets WHERE asset_id=$1", [assetId]);
  const row = rows[0];
  if (!row) return;

  await ensureCollection();

  // 归档/替代的资产从向量索引移除，避免语义检索命中死资产
  if (row.status !== "active") {
    await httpJson("DELETE", QDRANT_URL, "/collections/" + COLLECTION + "/points/" + assetId);
    return;
  }

  const text = textOf(row.asset_type, row.payload);
  await httpJson("PUT", QDRANT_URL, "/collections/" + COLLECTION + "/points", {
    points: [
      {
        id: assetId,
        vector: await embed(text),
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
      "SELECT asset_id, twin_id, asset_type, payload FROM assets WHERE status='active' ORDER BY created_at ASC, asset_id ASC LIMIT $1 OFFSET $2",
      [batchSize, offset],
    );
    if (rows.length === 0) break;

    const points = await Promise.all(
      rows.map(async (row) => ({
        id: row.asset_id,
        vector: await embed(textOf(row.asset_type, row.payload)),
        payload: { twin_id: row.twin_id, asset_type: row.asset_type },
      })),
    );
    await httpJson("PUT", QDRANT_URL, "/collections/" + COLLECTION + "/points", { points });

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

  const queryVec = await embed(query);
  const res = await httpJson("POST", QDRANT_URL, "/collections/" + COLLECTION + "/points/search", {
    vector: queryVec,
    filter: { must },
    limit: Math.min(opts.limit ?? 10, 100),
    with_payload: false,
  });

  const result = res.data as { result?: Array<{ id: string; score: number }> };
  return (result.result ?? []).map((p) => ({ asset_id: String(p.id), score: p.score }));
}