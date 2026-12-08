// 仓储层 — 所有 SQL 集中在此，Application Layer 只调用这些方法（第 0 节边界）。
import type { Tx } from "./pool.js";
import type {
  AssetType,
  Sensitivity,
  WriteOperation,
  WriteStatus,
} from "../domain/contracts.js";
import type { ClientPolicy } from "../domain/authorization.js";

export interface AssetRow {
  asset_id: string;
  twin_id: string;
  asset_type: AssetType;
  business_key: string | null;
  revision: number;
  status: "active" | "archived" | "superseded";
  superseded_by: string | null;
  sensitivity: Sensitivity;
  payload: unknown;
  provenance: unknown;
}

// ── 幂等：命中返回既有操作结果 ───────────────────────────
export async function findByIdempotency(
  tx: Tx,
  clientId: string,
  key: string,
): Promise<{
  operation_id: string;
  status: WriteStatus;
  asset_id: string | null;
  result_revision: number | null;
  message: string;
  next_action: string | null;
} | null> {
  const { rows } = await tx.query(
    `SELECT operation_id, status, asset_id, result_revision, message, next_action
       FROM write_operations WHERE client_id=$1 AND idempotency_key=$2`,
    [clientId, key],
  );
  return rows[0] ?? null;
}

// ── 读资产（update/supersede/archive 用 FOR UPDATE 上行锁）──
export async function lockAssetById(
  tx: Tx,
  assetId: string,
): Promise<AssetRow | null> {
  const { rows } = await tx.query(
    `SELECT asset_id, twin_id, asset_type, business_key, revision, status,
            superseded_by, sensitivity, payload, provenance
       FROM assets WHERE asset_id=$1 FOR UPDATE`,
    [assetId],
  );
  return rows[0] ?? null;
}

export async function lockAssetByBusinessKey(
  tx: Tx,
  twinId: string,
  assetType: AssetType,
  businessKey: string,
): Promise<AssetRow | null> {
  const { rows } = await tx.query(
    `SELECT asset_id, twin_id, asset_type, business_key, revision, status,
            superseded_by, sensitivity, payload, provenance
       FROM assets
      WHERE twin_id=$1 AND asset_type=$2 AND business_key=$3 AND status='active'
      FOR UPDATE`,
    [twinId, assetType, businessKey],
  );
  return rows[0] ?? null;
}

// ── 创建资产 ───────────────────────────────────────────
export async function insertAsset(
  tx: Tx,
  a: {
    twin_id: string;
    asset_type: AssetType;
    business_key: string | null;
    sensitivity: Sensitivity;
    payload: unknown;
    provenance: unknown;
  },
): Promise<{ asset_id: string; revision: number }> {
  const { rows } = await tx.query(
    `INSERT INTO assets (twin_id, asset_type, business_key, sensitivity, payload, provenance)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING asset_id, revision`,
    [
      a.twin_id,
      a.asset_type,
      a.business_key,
      a.sensitivity,
      JSON.stringify(a.payload),
      JSON.stringify(a.provenance),
    ],
  );
  return rows[0];
}

// ── 归档旧快照到 asset_revisions，再升级主表（正式更新）──
export async function archiveRevision(
  tx: Tx,
  old: AssetRow,
  operationId: string,
  changedBy: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO asset_revisions
       (asset_id, revision, status, sensitivity, payload, provenance, operation_id, changed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      old.asset_id,
      old.revision,
      old.status,
      old.sensitivity,
      JSON.stringify(old.payload),
      JSON.stringify(old.provenance),
      operationId,
      changedBy,
    ],
  );
}

export async function updateAsset(
  tx: Tx,
  assetId: string,
  next: {
    payload: unknown;
    provenance: unknown;
    sensitivity: Sensitivity;
    status?: "active" | "archived" | "superseded";
    superseded_by?: string | null;
  },
): Promise<{ revision: number }> {
  const { rows } = await tx.query(
    `UPDATE assets
        SET payload=$2, provenance=$3, sensitivity=$4,
            status=COALESCE($5,status), superseded_by=COALESCE($6,superseded_by),
            revision=revision+1, updated_at=now()
      WHERE asset_id=$1
      RETURNING revision`,
    [
      assetId,
      JSON.stringify(next.payload),
      JSON.stringify(next.provenance),
      next.sensitivity,
      next.status ?? null,
      next.superseded_by ?? null,
    ],
  );
  return rows[0];
}

// 仅回填 superseded_by 指针（不动 revision/status/payload），用于 supersede 第三步
export async function setSupersededBy(
  tx: Tx,
  assetId: string,
  newAssetId: string,
): Promise<void> {
  await tx.query(
    `UPDATE assets SET superseded_by=$2, updated_at=now() WHERE asset_id=$1`,
    [assetId, newAssetId],
  );
}

// ── 操作记录（幂等键 + 状态）───────────────────────────
export async function recordOperation(
  tx: Tx,
  op: {
    operation_id?: string; // 可预先生成，便于 asset_revisions 引用同一 opId
    idempotency_key: string;
    client_id: string;
    twin_id: string;
    asset_type: AssetType;
    asset_id: string | null;
    operation: WriteOperation;
    status: WriteStatus;
    result_revision: number | null;
    message: string;
    next_action: string | null;
    request: unknown;
  },
): Promise<string> {
  const { rows } = await tx.query(
    `INSERT INTO write_operations
       (operation_id, idempotency_key, client_id, twin_id, asset_type, asset_id, operation,
        status, result_revision, message, next_action, request)
     VALUES (COALESCE($1, gen_random_uuid()),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING operation_id`,
    [
      op.operation_id ?? null,
      op.idempotency_key,
      op.client_id,
      op.twin_id,
      op.asset_type,
      op.asset_id,
      op.operation,
      op.status,
      op.result_revision,
      op.message,
      op.next_action,
      JSON.stringify(op.request),
    ],
  );
  return rows[0].operation_id;
}

// ── 待审批队列 ─────────────────────────────────────────
export async function enqueueReview(
  tx: Tx,
  r: {
    operation_id: string;
    twin_id: string;
    asset_type: AssetType;
    asset_id: string | null;
    operation: WriteOperation;
    level: string;
    reason: string;
    payload: unknown;
    provenance: unknown;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO pending_reviews
       (operation_id, twin_id, asset_type, asset_id, operation, level, reason, payload, provenance)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      r.operation_id,
      r.twin_id,
      r.asset_type,
      r.asset_id,
      r.operation,
      r.level,
      r.reason,
      JSON.stringify(r.payload),
      JSON.stringify(r.provenance),
    ],
  );
}

// 取一条待审记录（未决）并上行锁，连带原始请求快照
export async function lockPendingReview(
  tx: Tx,
  operationId: string,
): Promise<{
  operation_id: string;
  twin_id: string;
  asset_type: AssetType;
  asset_id: string | null;
  operation: WriteOperation;
  level: string;
  reason: string;
  resolved_at: Date | null;
  request: unknown; // 来自 write_operations.request
} | null> {
  const { rows } = await tx.query(
    `SELECT pr.operation_id, pr.twin_id, pr.asset_type, pr.asset_id, pr.operation,
            pr.level, pr.reason, pr.resolved_at, wo.request
       FROM pending_reviews pr
       JOIN write_operations wo ON wo.operation_id = pr.operation_id
      WHERE pr.operation_id=$1
      FOR UPDATE OF pr`,
    [operationId],
  );
  return rows[0] ?? null;
}

// 列出待审记录（默认只列未决），支持按 twin / asset_type(s) / level 过滤 + 分页
export async function listPendingReviews(
  tx: Tx,
  filter: {
    twin_id?: string | undefined;
    asset_type?: AssetType | undefined;
    asset_types?: AssetType[] | undefined;
    level?: string | undefined;
    include_resolved?: boolean | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  },
): Promise<
  Array<{
    operation_id: string;
    twin_id: string;
    asset_type: AssetType;
    asset_id: string | null;
    operation: WriteOperation;
    level: string;
    reason: string;
    created_at: Date;
    resolved_at: Date | null;
    resolution: string | null;
  }>
> {
  if (filter.asset_types && filter.asset_types.length === 0) return [];
  const conds: string[] = [];
  const params: unknown[] = [];
  if (!filter.include_resolved) conds.push("resolved_at IS NULL");
  if (filter.twin_id) {
    params.push(filter.twin_id);
    conds.push(`twin_id=$${params.length}`);
  }
  if (filter.asset_type) {
    params.push(filter.asset_type);
    conds.push(`asset_type=$${params.length}`);
  } else if (filter.asset_types) {
    params.push(filter.asset_types);
    conds.push(`asset_type = ANY($${params.length}::asset_type[])`);
  }
  if (filter.level) {
    params.push(filter.level);
    conds.push(`level=$${params.length}`);
  }
  params.push(Math.min(filter.limit ?? 50, 200));
  const limitIdx = params.length;
  params.push(filter.offset ?? 0);
  const offsetIdx = params.length;

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const { rows } = await tx.query(
    `SELECT operation_id, twin_id, asset_type, asset_id, operation, level, reason,
            created_at, resolved_at, resolution
       FROM pending_reviews ${where}
      ORDER BY created_at ASC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params,
  );
  return rows;
}

// 查单条待审详情（含原始请求快照与挂起时的 payload/provenance）
export async function getPendingReviewDetail(
  tx: Tx,
  operationId: string,
): Promise<{
  operation_id: string;
  twin_id: string;
  asset_type: AssetType;
  asset_id: string | null;
  operation: WriteOperation;
  level: string;
  reason: string;
  payload: unknown;
  provenance: unknown;
  created_at: Date;
  resolved_at: Date | null;
  resolution: string | null;
  request: unknown;
} | null> {
  const { rows } = await tx.query(
    `SELECT pr.operation_id, pr.twin_id, pr.asset_type, pr.asset_id, pr.operation,
            pr.level, pr.reason, pr.payload, pr.provenance, pr.created_at,
            pr.resolved_at, pr.resolution, wo.request
       FROM pending_reviews pr
       JOIN write_operations wo ON wo.operation_id = pr.operation_id
      WHERE pr.operation_id=$1`,
    [operationId],
  );
  return rows[0] ?? null;
}

// 标记待审记录已决（approved / rejected）
export async function resolveReview(
  tx: Tx,
  operationId: string,
  resolution: "approved" | "rejected",
): Promise<void> {
  await tx.query(
    `UPDATE pending_reviews SET resolved_at=now(), resolution=$2 WHERE operation_id=$1`,
    [operationId, resolution],
  );
}

// 更新原挂起操作的终态（审批后把 pending_review 的 write_operations 行推进到最终状态，并回填落库产生的 asset_id / revision）
export async function updateOperationStatus(
  tx: Tx,
  operationId: string,
  status: WriteStatus,
  message: string,
  nextAction: string | null,
  assetId: string | null = null,
  resultRevision: number | null = null,
): Promise<void> {
  await tx.query(
    `UPDATE write_operations
        SET status=$2,
            message=$3,
            next_action=$4,
            asset_id=COALESCE($5, asset_id),
            result_revision=COALESCE($6, result_revision)
      WHERE operation_id=$1`,
    [operationId, status, message, nextAction, assetId, resultRevision],
  );
}

// ── Outbox：事件与写入同事务 ───────────────────────────
export async function enqueueEvent(
  tx: Tx,
  e: {
    event_type: string;
    twin_id: string;
    asset_id: string | null;
    operation_id: string;
    payload: unknown;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO outbox (event_type, twin_id, asset_id, operation_id, payload)
     VALUES ($1,$2,$3,$4,$5)`,
    [e.event_type, e.twin_id, e.asset_id, e.operation_id, JSON.stringify(e.payload)],
  );
}

// ── 资产读取（Read Tools 用，不加行锁）─────────────────

export interface AssetReadRow {
  asset_id: string;
  twin_id: string;
  asset_type: AssetType;
  business_key: string | null;
  revision: number;
  status: string;
  superseded_by: string | null;
  sensitivity: string;
  payload: unknown;
  provenance: unknown;
  created_at: Date;
  updated_at: Date;
}

export async function readAssetById(
  tx: Tx,
  assetId: string,
): Promise<AssetReadRow | null> {
  const { rows } = await tx.query(
    `SELECT asset_id, twin_id, asset_type, business_key, revision, status::text,
            superseded_by, sensitivity::text, payload, provenance, created_at, updated_at
       FROM assets WHERE asset_id=$1`,
    [assetId],
  );
  return rows[0] ?? null;
}

// 按 twin + 类型列出资产（默认只列 active），分页
export async function listAssets(
  tx: Tx,
  filter: {
    twin_id: string;
    asset_type?: AssetType | undefined;
    asset_types?: AssetType[] | undefined;
    status?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  },
): Promise<AssetReadRow[]> {
  if (filter.asset_types && filter.asset_types.length === 0) return [];
  const params: unknown[] = [filter.twin_id];
  const conds = ["twin_id=$1"];
  if (filter.asset_type) {
    params.push(filter.asset_type);
    conds.push(`asset_type=$${params.length}`);
  } else if (filter.asset_types) {
    params.push(filter.asset_types);
    conds.push(`asset_type = ANY($${params.length}::asset_type[])`);
  }
  params.push(filter.status ?? "active");
  conds.push(`status=$${params.length}::asset_status`);
  params.push(Math.min(filter.limit ?? 50, 200));
  const limitIdx = params.length;
  params.push(filter.offset ?? 0);
  const offsetIdx = params.length;
  const { rows } = await tx.query(
    `SELECT asset_id, twin_id, asset_type, business_key, revision, status::text,
            superseded_by, sensitivity::text, payload, provenance, created_at, updated_at
       FROM assets WHERE ${conds.join(" AND ")}
      ORDER BY updated_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params,
  );
  return rows;
}

// ── 版本历史（规划第 6 节）────────────────────────────

// 列出某资产的完整版本序列：历史快照（asset_revisions）+ 当前主表行，按 revision 升序。
export async function listRevisions(
  tx: Tx,
  assetId: string,
): Promise<
  Array<{
    revision: number;
    status: string;
    sensitivity: string;
    payload: unknown;
    provenance: unknown;
    is_current: boolean;
    operation_id: string | null; // 历史行有，当前行为 null
    changed_by: string | null;
    at: Date;
  }>
> {
  const { rows } = await tx.query(
    `SELECT revision, status::text, sensitivity::text, payload, provenance,
            false AS is_current, operation_id, changed_by, changed_at AS at
       FROM asset_revisions WHERE asset_id=$1
     UNION ALL
     SELECT revision, status::text, sensitivity::text, payload, provenance,
            true AS is_current, NULL::uuid, NULL::text, updated_at AS at
       FROM assets WHERE asset_id=$1
     ORDER BY revision ASC`,
    [assetId],
  );
  return rows;
}

// 取某资产指定 revision 的 payload（历史快照或当前行）
export async function getRevisionPayload(
  tx: Tx,
  assetId: string,
  revision: number,
): Promise<unknown | null> {
  const { rows } = await tx.query(
    `SELECT payload FROM asset_revisions WHERE asset_id=$1 AND revision=$2
     UNION ALL
     SELECT payload FROM assets WHERE asset_id=$1 AND revision=$2
     LIMIT 1`,
    [assetId, revision],
  );
  return rows[0]?.payload ?? null;
}

// 取资产当前状态（回滚接口构造请求用）
export async function getAssetCurrent(
  tx: Tx,
  assetId: string,
): Promise<{
  twin_id: string;
  asset_type: AssetType;
  revision: number;
  status: string;
  sensitivity: Sensitivity;
} | null> {
  const { rows } = await tx.query(
    `SELECT twin_id, asset_type, revision, status, sensitivity FROM assets WHERE asset_id=$1`,
    [assetId],
  );
  return rows[0] ?? null;
}

// 查目标资产归属（knowledge_link 校验用）：存在且属于同一 twin
export async function getAssetTwin(
  tx: Tx,
  assetId: string,
): Promise<{ twin_id: string; status: string } | null> {
  const { rows } = await tx.query(
    `SELECT twin_id, status FROM assets WHERE asset_id=$1`,
    [assetId],
  );
  return rows[0] ?? null;
}

// ── knowledge_link ─────────────────────────────────────
export async function insertEdge(
  tx: Tx,
  fromAsset: string,
  toAsset: string,
  relation: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO knowledge_edges (from_asset, to_asset, relation)
     VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [fromAsset, toAsset, relation],
  );
}

// ── 权限策略 + client 身份 ─────────────────────────────
export async function getPolicy(
  tx: Tx,
  clientId: string,
  assetType: AssetType,
): Promise<ClientPolicy | undefined> {
  const { rows } = await tx.query(
    `SELECT client_id, asset_type, can_read, can_write, max_sensitivity,
            allowed_ops, can_publish_skill, auto_commit
       FROM client_policies WHERE client_id=$1 AND asset_type=$2`,
    [clientId, assetType],
  );
  return rows[0] ?? undefined;
}

export async function getReadableAssetTypes(
  tx: Tx,
  clientId: string,
): Promise<AssetType[]> {
  const { rows } = await tx.query<{ asset_type: AssetType }>(
    `SELECT asset_type FROM client_policies WHERE client_id=$1 AND can_read=true`,
    [clientId],
  );
  return rows.map((r) => r.asset_type);
}

export async function getClient(
  tx: Tx,
  clientId: string,
): Promise<{
  client_id: string;
  token_hash: string;
  revoked: boolean;
  rate_limit_per_min: number;
} | null> {
  const { rows } = await tx.query(
    `SELECT client_id, token_hash, revoked, rate_limit_per_min FROM clients WHERE client_id=$1`,
    [clientId],
  );
  return rows[0] ?? null;
}

// 注册 / 更新 client（规划第 9 节 Client 注册）
export async function upsertClient(
  tx: Tx,
  c: {
    client_id: string;
    display_name?: string;
    provider?: string;
    token_hash: string;
    rate_limit_per_min?: number;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO clients (client_id, display_name, provider, token_hash, rate_limit_per_min)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (client_id) DO UPDATE
       SET display_name=EXCLUDED.display_name, provider=EXCLUDED.provider,
           token_hash=EXCLUDED.token_hash, rate_limit_per_min=EXCLUDED.rate_limit_per_min,
           revoked=false, updated_at=now()`,
    [c.client_id, c.display_name ?? "", c.provider ?? "", c.token_hash, c.rate_limit_per_min ?? 120],
  );
}

// Token 轮换：只换 token_hash（规划第 9 节 Token 轮换）
export async function rotateClientToken(
  tx: Tx,
  clientId: string,
  tokenHash: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE clients SET token_hash=$2, updated_at=now() WHERE client_id=$1`,
    [clientId, tokenHash],
  );
  return (rowCount ?? 0) > 0;
}

// 撤销 client（规划第 9 节 单独撤销）
export async function revokeClient(tx: Tx, clientId: string): Promise<boolean> {
  const { rowCount } = await tx.query(
    `UPDATE clients SET revoked=true, updated_at=now() WHERE client_id=$1`,
    [clientId],
  );
  return (rowCount ?? 0) > 0;
}

// ── 审计 ───────────────────────────────────────────────
export async function writeAudit(
  tx: Tx,
  a: {
    operation_id: string | null;
    client_id: string;
    twin_id: string | null;
    asset_id: string | null;
    asset_type: AssetType | null;
    operation: WriteOperation | null;
    status: WriteStatus | null;
    detail: string;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log
       (operation_id, client_id, twin_id, asset_id, asset_type, operation, status, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      a.operation_id,
      a.client_id,
      a.twin_id,
      a.asset_id,
      a.asset_type,
      a.operation,
      a.status,
      a.detail,
    ],
  );
}
