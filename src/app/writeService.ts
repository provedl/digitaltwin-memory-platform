// Application Layer — 统一写入服务（第 0/2/5/6 节的核心）。
// 一次写入 = 一个 DB 事务：身份与限流闸门 → 幂等检查 → 权限判级 → 乐观锁/冲突 → 落库 → 操作记录 → 事件。
// MCP 层只调用 handleWrite，绝不碰 SQL。
import type { z } from "zod";
import { withTransaction } from "../db/pool.js";
import type { Tx } from "../db/pool.js";
import * as repo from "../db/repository.js";
import {
  PayloadByType,
  WriteRequest,
  parsePayload,
  type Sensitivity,
  type WriteResult as TWriteResult,
} from "../domain/contracts.js";
import { authorize, maxSensitivity } from "../domain/authorization.js";
import { eventTypeFor } from "../domain/events.js";
import { authenticateClient } from "./clientAuth.js";

export interface AuthContext {
  token?: string | undefined; // client 的明文 Token，供 Application 层按 token_hash 校验
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function handleWrite(raw: unknown, auth: AuthContext = {}): Promise<TWriteResult> {
  // 1) 契约校验（严格 JSON Schema，规划第 65 行）
  const parsed = WriteRequest.safeParse(raw);
  if (!parsed.success) {
    return reject(null, "schema validation failed: " + parsed.error.message);
  }
  const req = parsed.data;

  // 防身份伪造：provenance.client_id 必须与请求方 client_id 一致
  if (req.provenance.client_id !== req.client_id) {
    return reject(null, "provenance.client_id must match client_id");
  }

  if (!isPlainObject(req.payload)) {
    return reject(null, "payload invalid: expected JSON object");
  }

  // 操作前置约束
  if (req.operation === "create" && req.asset_id !== null) {
    return reject(null, "create requires asset_id=null");
  }
  if (req.operation === "upsert" && !req.business_key) {
    return reject(null, "upsert requires business_key");
  }
  if (
    req.operation === "update" ||
    req.operation === "supersede" ||
    req.operation === "archive"
  ) {
    if (req.asset_id === null) return reject(null, `${req.operation} requires asset_id`);
    if (req.expected_revision === null) {
      return reject(null, `${req.operation} requires expected_revision`);
    }
  }
  if (req.operation === "propose" && req.asset_id !== null && req.expected_revision === null) {
    return reject(null, "propose on existing asset requires expected_revision");
  }

  // payload 预校验：
  //  - create / supersede / 新建 propose：必须完整满足领域 schema
  //  - update / 已有资产 propose：允许局部字段更新（事务内与旧 payload 合并后再做完整校验）
  //  - archive：不改 payload，允许空对象 {}
  //  - upsert：若未命中已有资产需完整 schema，命中则合并，先做 partial 校验拦截字段类型错误
  try {
    if (
      req.operation === "create" ||
      req.operation === "supersede" ||
      (req.operation === "propose" && req.asset_id === null)
    ) {
      parsePayload(req.asset_type, req.payload);
    } else if (req.operation !== "archive") {
      const schema = PayloadByType[req.asset_type] as z.AnyZodObject;
      schema.partial().parse(req.payload);
    }
  } catch (e) {
    return reject(null, "payload invalid: " + (e as Error).message);
  }

  try {
    return await withTransaction((tx) => runInTx(tx, req, { auth }));
  } catch (e) {
    return fail(null, (e as Error).message);
  }
}

export interface RunOpts {
  // 审批通过后的执行：已人工放行，跳过 requiresReview 入队，直接落库。
  reviewApproved?: boolean;
  // 原始请求的身份凭证（token），用于身份闸门校验。
  auth?: AuthContext;
  // 内部可信执行（如 approve）：跳过 token/限流校验，身份已在入口处验过。
  trustedInternal?: boolean;
}

// 供审批服务在已开启的事务内直接复用主写入逻辑（approve 时用）。
export async function runWriteInTx(
  tx: Tx,
  req: WriteRequest,
  opts: RunOpts,
): Promise<TWriteResult> {
  return runInTx(tx, req, opts);
}

async function runInTx(
  tx: Tx,
  req: WriteRequest,
  opts: RunOpts = {},
): Promise<TWriteResult> {
  // 2) 统一身份闸门（先于幂等查询）：撤销 + Token + 限流（规划第 9/199 节）。
  //    鉴权/限流拒绝只写 audit_log，绝不占用 write_operations 幂等键：
  //      · 防止撤销/无 token 请求通过重放 idempotency_key 探知原结果或抢注污染合法键；
  //      · 防止限流拒绝后客户端按 next_action 重试同一 idempotency_key 被永久锁死为 rejected。
  const client = await repo.getClient(tx, req.client_id);
  if (!opts.trustedInternal) {
    const idGate = authenticateClient(client, req.client_id, opts.auth?.token, {
      countRateLimit: false,
    });
    if (!idGate.ok) {
      const opId = crypto.randomUUID();
      await repo.writeAudit(tx, auditOf(opId, req, null, "rejected", idGate.reason));
      return {
        status: "rejected",
        asset_id: null,
        revision: null,
        operation_id: opId,
        message: idGate.reason,
        next_action: null,
      };
    }
    const rlGate = authenticateClient(client, req.client_id, opts.auth?.token, {
      countRateLimit: true,
    });
    if (!rlGate.ok) {
      const opId = crypto.randomUUID();
      const next = rlGate.reason === "rate limit exceeded" ? "retry after rate window" : null;
      await repo.writeAudit(tx, auditOf(opId, req, null, "rejected", rlGate.reason));
      return {
        status: "rejected",
        asset_id: null,
        revision: null,
        operation_id: opId,
        message: rlGate.reason,
        next_action: next,
      };
    }
  } else if (!client || client.revoked) {
    // 内部执行仍需 client 存在且未撤销
    return persistAndReturn(tx, req, null, null, "rejected", "client revoked or unknown", null);
  }

  // 3) 幂等：命中直接返回原结果（规划第 125/196 行）
  const existing = await repo.findByIdempotency(tx, req.client_id, req.idempotency_key);
  if (existing) {
    return {
      status: existing.status,
      asset_id: existing.asset_id,
      revision: existing.result_revision,
      operation_id: existing.operation_id,
      message: "idempotent replay: returning original result",
      next_action: existing.next_action,
    };
  }

  // 4) 定位已有资产（update/supersede/archive/propose by id；upsert by active business_key）
  let existingAsset = null as Awaited<ReturnType<typeof repo.lockAssetById>>;
  if (req.operation === "upsert" && req.business_key) {
    existingAsset = await repo.lockAssetByBusinessKey(
      tx,
      req.twin_id,
      req.asset_type,
      req.business_key,
    );
  } else if (req.asset_id) {
    existingAsset = await repo.lockAssetById(tx, req.asset_id);
    if (!existingAsset) {
      return persistAndReturn(tx, req, null, null, "rejected", "asset_id not found", null);
    }
    if (existingAsset.twin_id !== req.twin_id) {
      return persistAndReturn(tx, req, null, null, "rejected", "asset belongs to another twin", null);
    }
  }
  const isExisting = existingAsset !== null && req.operation !== "create";

  // 4b) 解析最终 payload（支持已有资产局部更新合并与 archive 空 payload）
  const rawPayloadObj = (isPlainObject(req.payload) ? req.payload : {}) as Record<string, unknown>;
  let payload: unknown;
  try {
    if (req.operation === "archive" && existingAsset) {
      payload = existingAsset.payload;
    } else if (
      isExisting &&
      existingAsset &&
      (req.operation === "update" || req.operation === "upsert" || req.operation === "propose")
    ) {
      const basePayload = isPlainObject(existingAsset.payload) ? existingAsset.payload : {};
      payload = parsePayload(req.asset_type, { ...basePayload, ...rawPayloadObj });
    } else {
      payload = parsePayload(req.asset_type, rawPayloadObj);
    }
  } catch (e) {
    return persistAndReturn(
      tx,
      req,
      existingAsset?.asset_id ?? null,
      null,
      "rejected",
      "payload invalid: " + (e as Error).message,
      null,
    );
  }

  // 5) 敏感级与权限判级（第 4 节）
  //    · 未传 sensitivity 时：已有资产沿用原敏感级（防默认 normal 静默降级），新建默认 normal。
  //    · 权限判级取 max(原资产敏感级, 目标敏感级)，防止低权限 client 传 normal 越权改/删 core 或 sensitive 资产。
  const targetSensitivity: Sensitivity =
    req.sensitivity ?? (isExisting && existingAsset ? existingAsset.sensitivity : "normal");
  const effectiveSensitivity: Sensitivity =
    isExisting && existingAsset
      ? maxSensitivity(existingAsset.sensitivity, targetSensitivity)
      : targetSensitivity;

  const aiProposed = req.provenance.origin_type === "ai_proposed";
  const skillPublish =
    req.asset_type === "skill" && (payload as { lifecycle?: string }).lifecycle === "published";
  const policy = await repo.getPolicy(tx, req.client_id, req.asset_type);
  const decision = authorize(policy, {
    operation: req.operation,
    assetType: req.asset_type,
    sensitivity: effectiveSensitivity,
    isExisting,
    skillPublish,
    aiProposed,
  });

  if (!decision.allowed) {
    return persistAndReturn(
      tx, req, existingAsset?.asset_id ?? null, null, "rejected", decision.reason, null,
    );
  }

  // 5b) Skill 发布必须测试通过（规划第 168 行）。只认 test_passed===true，不以 lifecycle 代替。
  if (skillPublish) {
    const explicitlyFailed = rawPayloadObj.test_passed === false;
    const mergedPassed = (payload as { test_passed?: boolean }).test_passed === true;
    if (explicitlyFailed || !mergedPassed) {
      return persistAndReturn(
        tx, req, existingAsset?.asset_id ?? null, null, "rejected",
        "skill publish requires test_passed=true", null,
      );
    }
  }

  // 5c) 非 active 资产不得再被修改（已 archived/superseded 的资产是终态）
  if (isExisting && existingAsset && existingAsset.status !== "active") {
    return persistAndReturn(
      tx, req, existingAsset.asset_id, existingAsset.revision, "rejected",
      `asset is ${existingAsset.status}, cannot modify`, null,
    );
  }

  // 5d) knowledge_link：校验目标节点存在且属于同一 twin（防跨 twin 建边、防外键异常变 failed）
  if (
    req.asset_type === "knowledge" &&
    (req.operation === "update" || req.operation === "create" || req.operation === "upsert" || req.operation === "propose")
  ) {
    const link = (payload as { link?: { to_asset?: string; relation?: string } }).link;
    if (link?.to_asset) {
      const target = await repo.getAssetTwin(tx, link.to_asset);
      if (!target) {
        return persistAndReturn(tx, req, existingAsset?.asset_id ?? null, null, "rejected",
          "knowledge_link target asset not found", null);
      }
      if (target.twin_id !== req.twin_id) {
        return persistAndReturn(tx, req, existingAsset?.asset_id ?? null, null, "rejected",
          "knowledge_link target belongs to another twin", null);
      }
    }
  }

  // 6) 乐观锁：对已有资产校验 expected_revision（第 5 节，规划第 114-116 行）
  if (isExisting && existingAsset && req.expected_revision !== null) {
    if (existingAsset.revision !== req.expected_revision) {
      const opId = await repo.recordOperation(tx, {
        idempotency_key: req.idempotency_key,
        client_id: req.client_id,
        twin_id: req.twin_id,
        asset_type: req.asset_type,
        asset_id: existingAsset.asset_id,
        operation: req.operation,
        status: "conflict",
        result_revision: existingAsset.revision,
        message: `revision mismatch: expected ${req.expected_revision}, current ${existingAsset.revision}`,
        next_action: `refetch current revision ${existingAsset.revision} and retry`,
        request: req,
      });
      // 冲突也发事件（规划第 162 行 AssetConflictDetected）
      await repo.enqueueEvent(tx, {
        event_type: "AssetConflictDetected",
        twin_id: req.twin_id,
        asset_id: existingAsset.asset_id,
        operation_id: opId,
        payload: { expected: req.expected_revision, current: existingAsset.revision },
      });
      await repo.writeAudit(tx, auditOf(opId, req, existingAsset.asset_id, "conflict", decision.reason));
      return {
        status: "conflict",
        asset_id: existingAsset.asset_id,
        revision: existingAsset.revision,
        operation_id: opId,
        message: `revision mismatch: expected ${req.expected_revision}, current ${existingAsset.revision}`,
        next_action: `refetch current revision ${existingAsset.revision} and retry`,
      };
    }
  }

  const normalizedReq: WriteRequest = { ...req, payload, sensitivity: targetSensitivity };

  // 7) 需要人工审批 → pending_review（propose / ai_proposed / L3 / 未开 auto_commit）
  //    reviewApproved：审批已放行，跳过入队直接落库。
  if (decision.requiresReview && !opts.reviewApproved) {
    const opId = await repo.recordOperation(tx, {
      idempotency_key: req.idempotency_key,
      client_id: req.client_id,
      twin_id: req.twin_id,
      asset_type: req.asset_type,
      asset_id: existingAsset?.asset_id ?? null,
      operation: req.operation,
      status: "pending_review",
      result_revision: existingAsset?.revision ?? null,
      message: `queued for review (${decision.level}): ${decision.reason}`,
      next_action: "await human approval",
      request: normalizedReq,
    });
    await repo.enqueueReview(tx, {
      operation_id: opId,
      twin_id: req.twin_id,
      asset_type: req.asset_type,
      asset_id: existingAsset?.asset_id ?? null,
      operation: req.operation,
      level: decision.level,
      reason: decision.reason,
      payload,
      provenance: req.provenance,
    });
    // Skill 候选提案入待审时发 SkillProposed 事件（规划第 8 节）
    if (req.asset_type === "skill" && (req.operation === "propose" || !isExisting) && !skillPublish) {
      await repo.enqueueEvent(tx, {
        event_type: "SkillProposed",
        twin_id: req.twin_id,
        asset_id: existingAsset?.asset_id ?? null,
        operation_id: opId,
        payload: { operation: req.operation, reason: decision.reason },
      });
    }
    await repo.writeAudit(tx, auditOf(opId, req, existingAsset?.asset_id ?? null, "pending_review", decision.reason));
    return {
      status: "pending_review",
      asset_id: existingAsset?.asset_id ?? null,
      revision: existingAsset?.revision ?? null,
      operation_id: opId,
      message: `queued for review (${decision.level}): ${decision.reason}`,
      next_action: "await human approval",
    };
  }

  // 8) 正式提交 → 落库（第 5 节事务核心）
  // 事务开头就确定 opId，使 asset_revisions 能引用真实操作，不再是孤儿占位。
  const opId = crypto.randomUUID();
  let assetId: string;
  let revision: number;
  let wasCreated = false;
  let supersededOldId: string | null = null; // supersede 时记旧资产 id，供补发下线事件

  if (req.operation === "archive") {
    // 归档：旧快照入 revisions，主表状态 archived、版本+1
    const a = existingAsset!;
    await repo.archiveRevision(tx, a, opId, req.client_id);
    const r = await repo.updateAsset(tx, a.asset_id, {
      payload: a.payload,
      provenance: req.provenance,
      sensitivity: a.sensitivity,
      status: "archived",
    });
    assetId = a.asset_id;
    revision = r.revision;
  } else if (existingAsset && req.operation === "supersede") {
    // 替代：先把旧资产转 superseded 腾出 business_key（唯一索引仅约束 active），
    // 再创建新 active 资产承载新事实；最后回填 superseded_by。顺序不可颠倒，否则唯一约束冲突。
    const a = existingAsset;
    await repo.archiveRevision(tx, a, opId, req.client_id);
    // 1) 旧资产先下线（此时还不知道新 id，superseded_by 稍后回填）
    await repo.updateAsset(tx, a.asset_id, {
      payload: a.payload,
      provenance: req.provenance,
      sensitivity: a.sensitivity,
      status: "superseded",
    });
    // 2) 旧 key 已腾出，创建新资产继承业务身份
    const created = await repo.insertAsset(tx, {
      twin_id: req.twin_id,
      asset_type: req.asset_type,
      business_key: req.business_key ?? a.business_key,
      sensitivity: targetSensitivity,
      payload,
      provenance: req.provenance,
    });
    // 3) 回填旧资产的 superseded_by 指向新资产
    await repo.setSupersededBy(tx, a.asset_id, created.asset_id);
    assetId = created.asset_id;
    revision = created.revision;
    wasCreated = true;
    supersededOldId = a.asset_id;
  } else if (
    existingAsset &&
    (req.operation === "update" || req.operation === "upsert" || req.operation === "propose")
  ) {
    // 更新已有（含 upsert 命中 active 资产、以及针对已有资产的 propose 审批通过）：旧快照入 revisions，主表换 payload、版本+1
    const a = existingAsset;
    await repo.archiveRevision(tx, a, opId, req.client_id);
    const r = await repo.updateAsset(tx, a.asset_id, {
      payload,
      provenance: req.provenance,
      sensitivity: targetSensitivity,
      status: "active",
    });
    assetId = a.asset_id;
    revision = r.revision;
  } else {
    // 创建新资产（create、upsert 未命中、或新建类 propose 审批通过）
    const created = await repo.insertAsset(tx, {
      twin_id: req.twin_id,
      asset_type: req.asset_type,
      business_key: req.business_key,
      sensitivity: targetSensitivity,
      payload,
      provenance: req.provenance,
    });
    assetId = created.asset_id;
    revision = created.revision;
    wasCreated = true;
  }

  // 8b) knowledge_link：把关系写入图表（规划 knowledge_link 的真实语义）
  if (req.asset_type === "knowledge" && req.operation !== "archive") {
    const link = (payload as { link?: { to_asset?: string; relation?: string } }).link;
    if (link?.to_asset && link.relation) {
      await repo.insertEdge(tx, assetId, link.to_asset, link.relation);
    }
  }

  // 记录操作为 committed（只有真正落库才叫 committed，规划第 147 行）
  await repo.recordOperation(tx, {
    operation_id: opId,
    idempotency_key: req.idempotency_key,
    client_id: req.client_id,
    twin_id: req.twin_id,
    asset_type: req.asset_type,
    asset_id: assetId,
    operation: req.operation,
    status: "committed",
    result_revision: revision,
    message: "committed",
    next_action: null,
    request: normalizedReq,
  });

  // 9) 领域事件入 outbox（同事务，按实际落库动作推导 Created/Updated，第 6 节）
  const evt = eventTypeFor(req.asset_type, req.operation, {
    skillPublished: skillPublish,
    isCreate: wasCreated,
  });
  if (evt) {
    await repo.enqueueEvent(tx, {
      event_type: evt,
      twin_id: req.twin_id,
      asset_id: assetId,
      operation_id: opId,
      payload: { revision, operation: req.operation },
    });
  }

  // 9b) supersede：旧资产已转 superseded，必须单独发事件让 reindex 把它从向量库下线
  if (supersededOldId) {
    await repo.enqueueEvent(tx, {
      event_type: eventTypeFor(req.asset_type, "update", { isCreate: false }) ?? "MemoryUpdated",
      twin_id: req.twin_id,
      asset_id: supersededOldId,
      operation_id: opId,
      payload: { superseded_by: assetId, operation: "supersede_retire" },
    });
  }

  await repo.writeAudit(tx, auditOf(opId, req, assetId, "committed", "committed"));

  return {
    status: "committed",
    asset_id: assetId,
    revision,
    operation_id: opId,
    message: "committed",
    next_action: null,
  };
}

// ── 工具函数 ────────────────────────────────────────────

// 在事务内记录一个终态操作并返回结果（用于已通过身份校验后的业务 rejected 分支）
async function persistAndReturn(
  tx: Tx,
  req: WriteRequest,
  assetId: string | null,
  revision: number | null,
  status: TWriteResult["status"],
  message: string,
  nextAction: string | null,
): Promise<TWriteResult> {
  const opId = await repo.recordOperation(tx, {
    idempotency_key: req.idempotency_key,
    client_id: req.client_id,
    twin_id: req.twin_id,
    asset_type: req.asset_type,
    asset_id: assetId,
    operation: req.operation,
    status,
    result_revision: revision,
    message,
    next_action: nextAction,
    request: req,
  });
  await repo.writeAudit(tx, auditOf(opId, req, assetId, status, message));
  return { status, asset_id: assetId, revision, operation_id: opId, message, next_action: nextAction };
}

function auditOf(
  operationId: string,
  req: WriteRequest,
  assetId: string | null,
  status: TWriteResult["status"],
  detail: string,
) {
  return {
    operation_id: operationId,
    client_id: req.client_id,
    twin_id: req.twin_id,
    asset_id: assetId,
    asset_type: req.asset_type,
    operation: req.operation,
    status,
    detail,
  };
}

// 契约层面的早退（还没进事务）
function reject(assetId: string | null, message: string): TWriteResult {
  return {
    status: "rejected",
    asset_id: assetId,
    revision: null,
    operation_id: crypto.randomUUID(),
    message,
    next_action: null,
  };
}

function fail(assetId: string | null, message: string): TWriteResult {
  return {
    status: "failed",
    asset_id: assetId,
    revision: null,
    operation_id: crypto.randomUUID(),
    message,
    next_action: null,
  };
}
