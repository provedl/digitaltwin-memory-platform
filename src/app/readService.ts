// 读服务 — Read Tools 的业务入口。
// 安全边界与写路径对等：统一身份闸门（撤销 + token + 限流）→ 再做 can_read 权限（下推到 SQL / Qdrant 保证分页与 Top-K 准确）。
// 语义检索：Qdrant 出 id → 回主库读内容（单一 SoT）。
import { pool, type Tx } from "../db/pool.js";
import * as repo from "../db/repository.js";
import { AssetStatus, type AssetType } from "../domain/contracts.js";
import { authenticateClient } from "./clientAuth.js";
import type { AuthContext } from "./writeService.js";
import { semanticSearch } from "./qdrantProjection.js";

export interface ReadDenied {
  denied: true;
  reason: string;
}

function denied(reason: string): ReadDenied {
  return { denied: true, reason };
}

// 统一身份闸门：读路径入口调用，和写路径走同一 authenticateClient。
async function gate(c: Tx, clientId: string, auth: AuthContext): Promise<ReadDenied | null> {
  const client = await repo.getClient(c, clientId);
  const g = authenticateClient(client, clientId, auth.token);
  return g.ok ? null : denied(g.reason);
}

// 读权限（client 身份已在 gate 验过，这里只查 policy）
async function canRead(c: Tx, clientId: string, assetType: AssetType): Promise<boolean> {
  const policy = await repo.getPolicy(c, clientId, assetType);
  return policy?.can_read === true;
}

// 读单条资产
export async function readAsset(clientId: string, assetId: string, auth: AuthContext = {}) {
  const c = await pool.connect();
  try {
    const g = await gate(c, clientId, auth);
    if (g) return g;
    const row = await repo.readAssetById(c, assetId);
    if (!row) return denied("asset not found");
    if (!(await canRead(c, clientId, row.asset_type))) {
      return denied(`no read permission for ${row.asset_type}`);
    }
    return row;
  } finally {
    c.release();
  }
}

// 列出某 twin 下资产（指定类型需 can_read；不指定则把可读类型列表下推到 SQL，防止分页被无权限记录吞掉）
export async function listAssets(
  clientId: string,
  filter: {
    twin_id: string;
    asset_type?: AssetType | undefined;
    status?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  },
  auth: AuthContext = {},
) {
  if (filter.status !== undefined && !AssetStatus.safeParse(filter.status).success) {
    return denied(`invalid status '${filter.status}', expected active|archived|superseded`);
  }
  const c = await pool.connect();
  try {
    const g = await gate(c, clientId, auth);
    if (g) return g;
    if (filter.asset_type) {
      if (!(await canRead(c, clientId, filter.asset_type))) {
        return denied(`no read permission for ${filter.asset_type}`);
      }
      return await repo.listAssets(c, { ...filter, asset_type: filter.asset_type });
    }
    const readableTypes = await repo.getReadableAssetTypes(c, clientId);
    if (readableTypes.length === 0) return [];
    return await repo.listAssets(c, { ...filter, asset_types: readableTypes });
  } finally {
    c.release();
  }
}

// 语义检索：可读类型下推到 Qdrant filter → 出候选 id → 回主库核对 active 并读内容
export async function search(
  clientId: string,
  twinId: string,
  query: string,
  opts: { assetType?: AssetType; limit?: number } = {},
  auth: AuthContext = {},
) {
  const c = await pool.connect();
  try {
    const g = await gate(c, clientId, auth);
    if (g) return g;
    let allowedTypes: AssetType[];
    if (opts.assetType) {
      if (!(await canRead(c, clientId, opts.assetType))) {
        return denied(`no read permission for ${opts.assetType}`);
      }
      allowedTypes = [opts.assetType];
    } else {
      allowedTypes = await repo.getReadableAssetTypes(c, clientId);
      if (allowedTypes.length === 0) return [];
    }

    const hits = await semanticSearch(twinId, query, {
      ...(opts.assetType ? { assetType: opts.assetType } : { assetTypes: allowedTypes }),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    const allowedSet = new Set<string>(allowedTypes);
    const out: Array<{ asset_id: string; score: number; payload: unknown; asset_type: string }> = [];
    for (const hit of hits) {
      const row = await repo.readAssetById(c, hit.asset_id);
      if (!row || row.status !== "active") continue; // 回主库核对，死资产不返回
      if (!allowedSet.has(row.asset_type)) continue;
      out.push({
        asset_id: hit.asset_id,
        score: hit.score,
        payload: row.payload,
        asset_type: row.asset_type,
      });
    }
    return out;
  } finally {
    c.release();
  }
}
