// 版本历史 / diff / 回滚 — 规划第 6 节（版本历史查询、版本差异比较、回滚）。
// 历史与 diff 为只读；回滚走 writeService 正式写入路径（乐观锁 + 新 revision + 事件），
// 不直接改表——回滚是"以旧内容作一次新的正式更新"，而非倒退版本号。
import { pool, type Tx } from "../db/pool.js";
import * as repo from "../db/repository.js";
import { handleWrite, type AuthContext } from "./writeService.js";
import { authenticateClient } from "./clientAuth.js";
import type { WriteRequest, WriteResult, OriginType } from "../domain/contracts.js";

export interface AccessDenied {
  denied: true;
  reason: string;
}

// 身份闸门 + 资产读权限：历史/diff 需对资产的 asset_type 有 can_read。
async function authorizeRead(
  c: Tx,
  clientId: string,
  assetId: string,
  auth: AuthContext,
): Promise<AccessDenied | null> {
  const client = await repo.getClient(c, clientId);
  const g = authenticateClient(client, clientId, auth.token);
  if (!g.ok) return { denied: true, reason: g.reason };
  const cur = await repo.getAssetCurrent(c, assetId);
  if (!cur) return { denied: true, reason: "asset not found" };
  const policy = await repo.getPolicy(c, clientId, cur.asset_type);
  if (policy?.can_read !== true) return { denied: true, reason: `no read permission for ${cur.asset_type}` };
  return null;
}

// ── 版本历史查询 ───────────────────────────────────────
export async function getHistory(clientId: string, assetId: string, auth: AuthContext = {}) {
  const c = await pool.connect();
  try {
    const d = await authorizeRead(c, clientId, assetId, auth);
    if (d) return d;
    return await repo.listRevisions(c, assetId);
  } finally {
    c.release();
  }
}

// ── 版本差异比较 ───────────────────────────────────────
export interface FieldDiff {
  field: string;
  change: "added" | "removed" | "changed";
  from: unknown;
  to: unknown;
}

// 浅层字段级 diff（payload 顶层键）。深层结构用 JSON 值相等判断。
function diffPayload(a: Record<string, unknown>, b: Record<string, unknown>): FieldDiff[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs: FieldDiff[] = [];
  for (const k of keys) {
    const inA = k in a;
    const inB = k in b;
    if (inA && !inB) {
      diffs.push({ field: k, change: "removed", from: a[k], to: undefined });
    } else if (!inA && inB) {
      diffs.push({ field: k, change: "added", from: undefined, to: b[k] });
    } else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      diffs.push({ field: k, change: "changed", from: a[k], to: b[k] });
    }
  }
  return diffs;
}

export async function diff(
  clientId: string,
  assetId: string,
  fromRevision: number,
  toRevision: number,
  auth: AuthContext = {},
): Promise<{ from: number; to: number; diffs: FieldDiff[] } | { error: string } | AccessDenied> {
  const c = await pool.connect();
  try {
    const d = await authorizeRead(c, clientId, assetId, auth);
    if (d) return d;
    const from = await repo.getRevisionPayload(c, assetId, fromRevision);
    const to = await repo.getRevisionPayload(c, assetId, toRevision);
    if (from === null) return { error: `revision ${fromRevision} not found` };
    if (to === null) return { error: `revision ${toRevision} not found` };
    return {
      from: fromRevision,
      to: toRevision,
      diffs: diffPayload(from as Record<string, unknown>, to as Record<string, unknown>),
    };
  } finally {
    c.release();
  }
}

// ── 回滚 ───────────────────────────────────────────────
// 把资产内容回滚到 targetRevision：取该版本的 payload，作为一次正式 update 提交。
// 由 clientId 发起（透传 auth.token，走该 client 的身份与权限判级，core/敏感资产进 pending_review）。
export async function rollback(
  assetId: string,
  targetRevision: number,
  clientId: string,
  authOrProvider: (AuthContext & { provider?: string }) | string = {},
  maybeAuth: AuthContext = {},
): Promise<WriteResult | { error: string }> {
  const auth: AuthContext =
    typeof authOrProvider === "string" ? maybeAuth : authOrProvider;
  const provider =
    typeof authOrProvider === "string"
      ? authOrProvider
      : (authOrProvider.provider ?? clientId);

  const c = await pool.connect();
  let current: Awaited<ReturnType<typeof repo.getAssetCurrent>>;
  let targetPayload: unknown;
  try {
    // 预检身份（countRateLimit:false，避免与后续 handleWrite 重复扣减限流额度；防止无凭证探针枚举资产）
    const client = await repo.getClient(c, clientId);
    const gate = authenticateClient(client, clientId, auth.token, { countRateLimit: false });
    if (!gate.ok) {
      return {
        status: "rejected",
        asset_id: null,
        revision: null,
        operation_id: crypto.randomUUID(),
        message: gate.reason,
        next_action: null,
      };
    }

    current = await repo.getAssetCurrent(c, assetId);
    if (!current) return { error: "asset not found" };
    targetPayload = await repo.getRevisionPayload(c, assetId, targetRevision);
    if (targetPayload === null) return { error: `revision ${targetRevision} not found` };
  } finally {
    c.release();
  }

  if (current.status !== "active") {
    return { error: `asset is ${current.status}, cannot rollback` };
  }

  const req: WriteRequest = {
    twin_id: current.twin_id,
    client_id: clientId,
    asset_type: current.asset_type,
    asset_id: assetId,
    operation: "update",
    payload: targetPayload,
    expected_revision: current.revision, // 乐观锁：回滚基于当前版本
    idempotency_key: `rollback:${assetId}:${targetRevision}:${current.revision}`,
    provenance: {
      provider,
      client_id: clientId,
      origin_type: "observed" as OriginType, // 回滚是系统动作，非用户新经验
      conversation_ref: null,
      evidence_refs: [`rollback-to-rev-${targetRevision}`],
      created_at: new Date().toISOString(),
    },
    requested_at: new Date().toISOString(),
    business_key: null,
    sensitivity: current.sensitivity,
  };

  return handleWrite(req, auth);
}
