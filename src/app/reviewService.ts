// 审批闭环 — P1。pending_review 入队后的放行/拒绝执行。
// approve：取出原始请求快照，以 reviewApproved 旁路执行真正的写入（走同一套乐观锁/状态机/事件）。
// reject：标记关闭，不落库。
// 两者都在单事务内完成，并把原挂起操作推进到最终状态（含回填 asset_id 与 result_revision）。
import { withTransaction, pool } from "../db/pool.js";
import * as repo from "../db/repository.js";
import {
  WriteRequest,
  type AssetType,
  type WriteResult as TWriteResult,
} from "../domain/contracts.js";
import { runWriteInTx } from "./writeService.js";
import { authenticateClient } from "./clientAuth.js";

// ── 审批队列查询（只读）────────────────────────────────

export interface ReviewFilter {
  twin_id?: string | undefined;
  asset_type?: AssetType | undefined;
  level?: string | undefined;
  include_resolved?: boolean | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface ReviewAccessDenied {
  denied: true;
  reason: string;
}

// 审批查询的身份闸门：撤销 + token + 限流。
// caller 省略（内部管理台可信调用）时跳过校验；MCP client 调用时还按其 can_read 过滤资产类型，防越权读取敏感待审内容。
async function reviewGate(
  c: Parameters<typeof repo.listPendingReviews>[0],
  caller?: { clientId: string; auth?: { token?: string | undefined } },
): Promise<ReviewAccessDenied | null> {
  if (!caller) return null;
  const client = await repo.getClient(c, caller.clientId);
  const g = authenticateClient(client, caller.clientId, caller.auth?.token);
  return g.ok ? null : { denied: true, reason: g.reason };
}

// 列出待审记录（默认只列未决）
export async function listReviews(
  filter: ReviewFilter = {},
  caller?: { clientId: string; auth?: { token?: string | undefined } },
) {
  const c = await pool.connect();
  try {
    const d = await reviewGate(c, caller);
    if (d) return d;
    if (caller) {
      const readable = await repo.getReadableAssetTypes(c, caller.clientId);
      if (filter.asset_type) {
        if (!readable.includes(filter.asset_type)) {
          return { denied: true as const, reason: `no read permission for ${filter.asset_type}` };
        }
        return await repo.listPendingReviews(c, filter);
      }
      return await repo.listPendingReviews(c, { ...filter, asset_types: readable });
    }
    return await repo.listPendingReviews(c, filter);
  } finally {
    c.release();
  }
}

// 查单条待审详情（含原始请求与证据）
export async function getReview(
  operationId: string,
  caller?: { clientId: string; auth?: { token?: string | undefined } },
) {
  const c = await pool.connect();
  try {
    const d = await reviewGate(c, caller);
    if (d) return d;
    const detail = await repo.getPendingReviewDetail(c, operationId);
    if (!detail) return null;
    if (caller) {
      const policy = await repo.getPolicy(c, caller.clientId, detail.asset_type);
      if (policy?.can_read !== true) {
        return { denied: true as const, reason: `no read permission for ${detail.asset_type}` };
      }
    }
    return detail;
  } finally {
    c.release();
  }
}

export interface ReviewOutcome {
  operation_id: string; // 被审批的原操作
  resolution: "approved" | "rejected";
  result: TWriteResult | null; // approve 时为真正执行的结果；reject 时为 null
  message: string;
}

export async function approve(operationId: string, reviewer: string): Promise<ReviewOutcome> {
  return withTransaction(async (tx) => {
    const pr = await repo.lockPendingReview(tx, operationId);
    if (!pr) {
      return { operation_id: operationId, resolution: "approved", result: null, message: "pending review not found" };
    }
    if (pr.resolved_at) {
      // 已决：幂等返回，不重复执行
      return { operation_id: operationId, resolution: "approved", result: null, message: "already resolved" };
    }

    // 还原原始请求快照
    const req = WriteRequest.parse(pr.request);

    // 用派生幂等键执行，避免命中原 pending_review 的幂等记录，并让重复 approve 幂等
    const execReq: WriteRequest = { ...req, idempotency_key: `review:${operationId}` };

    const result = await runWriteInTx(tx, execReq, { reviewApproved: true, trustedInternal: true });

    // 标记审批已决，并把原挂起操作推进到执行结果的终态（同步回填产生的 asset_id 与 revision）
    await repo.resolveReview(tx, operationId, "approved");
    await repo.updateOperationStatus(
      tx,
      operationId,
      result.status,
      `approved by ${reviewer}: ${result.message}`,
      result.next_action,
      result.asset_id,
      result.revision,
    );
    await repo.writeAudit(tx, {
      operation_id: operationId,
      client_id: req.client_id,
      twin_id: req.twin_id,
      asset_id: result.asset_id,
      asset_type: req.asset_type,
      operation: req.operation,
      status: result.status,
      detail: `review approved by ${reviewer}`,
    });

    return {
      operation_id: operationId,
      resolution: "approved",
      result,
      message: `approved → ${result.status}`,
    };
  });
}

export async function reject(operationId: string, reviewer: string, note = ""): Promise<ReviewOutcome> {
  return withTransaction(async (tx) => {
    const pr = await repo.lockPendingReview(tx, operationId);
    if (!pr) {
      return { operation_id: operationId, resolution: "rejected", result: null, message: "pending review not found" };
    }
    if (pr.resolved_at) {
      return { operation_id: operationId, resolution: "rejected", result: null, message: "already resolved" };
    }

    const req = WriteRequest.parse(pr.request);

    await repo.resolveReview(tx, operationId, "rejected");
    await repo.updateOperationStatus(
      tx,
      operationId,
      "rejected",
      `rejected by ${reviewer}${note ? ": " + note : ""}`,
      null,
    );
    await repo.writeAudit(tx, {
      operation_id: operationId,
      client_id: req.client_id,
      twin_id: req.twin_id,
      asset_id: pr.asset_id,
      asset_type: req.asset_type,
      operation: req.operation,
      status: "rejected",
      detail: `review rejected by ${reviewer}${note ? ": " + note : ""}`,
    });

    return { operation_id: operationId, resolution: "rejected", result: null, message: "rejected" };
  });
}
