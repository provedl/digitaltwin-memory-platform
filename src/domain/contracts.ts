// 统一写入契约 — 对应 IMPLEMENTATION-PLAN.md 第 2 节。
// MCP 层与 Application 层共享这些 Zod schema，保证 Tool 入参与业务入口同构。
import { z } from "zod";

// ── 枚举 ──────────────────────────────────────────────
export const AssetType = z.enum(["memory", "knowledge", "experience", "skill"]);
export type AssetType = z.infer<typeof AssetType>;

export const WriteOperation = z.enum([
  "create",
  "update",
  "upsert",
  "supersede",
  "archive",
  "propose",
]);
export type WriteOperation = z.infer<typeof WriteOperation>;

export const WriteStatus = z.enum([
  "accepted",
  "committed",
  "pending_review",
  "conflict",
  "rejected",
  "failed",
]);
export type WriteStatus = z.infer<typeof WriteStatus>;

export const AssetStatus = z.enum(["active", "archived", "superseded"]);
export type AssetStatus = z.infer<typeof AssetStatus>;

export const Sensitivity = z.enum(["normal", "core", "sensitive"]);
export type Sensitivity = z.infer<typeof Sensitivity>;

export const OriginType = z.enum([
  "user_stated",
  "user_executed",
  "ai_proposed", // ← 默认不得当作已执行经验（规划第 108 行）
  "observed",
]);
export type OriginType = z.infer<typeof OriginType>;

// ── Provenance（第 2.3 节）────────────────────────────
export const Provenance = z.object({
  provider: z.string().min(1),
  client_id: z.string().min(1),
  origin_type: OriginType,
  conversation_ref: z.string().nullable().default(null),
  evidence_refs: z.array(z.string()).default([]),
  created_at: z.string().datetime(),
});
export type Provenance = z.infer<typeof Provenance>;

// ── 领域 payload（按资产类型）──────────────────────────
// 保持精简但有区分度；真实领域字段可在 P1+ 扩展。
export const MemoryPayload = z.object({
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
});

export const KnowledgePayload = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  tags: z.array(z.string()).default([]),
  // knowledge_link 用：指向目标资产与关系名（图式关联，写入 knowledge_edges）
  link: z
    .object({
      to_asset: z.string().uuid(),
      relation: z.string().min(1),
    })
    .optional(),
});

export const ExperiencePayload = z.object({
  summary: z.string().min(1),
  detail: z.string().default(""),
  // 经验是否已被用户实际执行验证；ai_proposed 默认 false
  verified: z.boolean().default(false),
  // experience_reflect / experience_feedback 扩展字段
  reflection: z.string().optional(),
  feedback: z.string().optional(),
});

export const SkillPayload = z.object({
  name: z.string().min(1),
  spec: z.string().min(1),
  lifecycle: z.enum(["draft", "tested", "published"]).default("draft"),
  test_passed: z.boolean().default(false),
  // skill_test_submit / skill_feedback 扩展字段
  test_report: z.string().optional(),
  feedback: z.string().optional(),
});

export const PayloadByType: Record<AssetType, z.ZodTypeAny> = {
  memory: MemoryPayload,
  knowledge: KnowledgePayload,
  experience: ExperiencePayload,
  skill: SkillPayload,
};

// ── 统一写入请求（第 2.1 节）──────────────────────────
export const WriteRequest = z.object({
  twin_id: z.string().uuid(),
  client_id: z.string().min(1),
  asset_type: AssetType,
  asset_id: z.string().uuid().nullable(),
  operation: WriteOperation,
  payload: z.unknown(), // 按 asset_type 二次校验
  expected_revision: z.number().int().nonnegative().nullable(),
  idempotency_key: z.string().min(8),
  provenance: Provenance,
  requested_at: z.string().datetime(),
  // upsert 需要业务唯一键；其余可选
  business_key: z.string().min(1).nullable().default(null),
  // 未显式传入时：新建默认 normal，更新默认沿用已有资产 sensitivity（避免静默降级）
  sensitivity: Sensitivity.optional(),
});
export type WriteRequest = z.infer<typeof WriteRequest>;

// ── 统一写入响应（第 2.2 节）──────────────────────────
export const WriteResult = z.object({
  status: WriteStatus,
  asset_id: z.string().uuid().nullable(),
  revision: z.number().int().nullable(),
  operation_id: z.string().uuid(),
  message: z.string(),
  next_action: z.string().nullable(),
});
export type WriteResult = z.infer<typeof WriteResult>;

// 把请求的 payload 按类型做二次严格校验，返回解析后的对象或抛错
export function parsePayload(assetType: AssetType, payload: unknown) {
  return PayloadByType[assetType].parse(payload);
}
