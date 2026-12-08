// MCP 写 Tools 定义 — 17 个（第 3 节；规划第 2 节 Memory4+Knowledge4+Experience4+Skill5）。
// 每个 Tool 拥有针对自身领域与动作的严格 Zod Payload Schema，并支持 upsert / propose 写入模式（规划第 3 节）。
// MCP 层把 Tool 调用翻译为 Application Command，调用 handleWrite，不碰 DB。
import { z } from "zod";
import {
  AssetType,
  ExperiencePayload,
  KnowledgePayload,
  MemoryPayload,
  OriginType,
  Sensitivity,
  SkillPayload,
  WriteOperation,
} from "../domain/contracts.js";

const ProvenanceInput = z.object({
  provider: z.string().min(1),
  origin_type: OriginType,
  conversation_ref: z.string().nullable().default(null),
  evidence_refs: z.array(z.string()).default([]),
});

// 通用兜底 shape（保留导出兼容外部引用）
export const toolInputShape = {
  twin_id: z.string().uuid(),
  asset_id: z.string().uuid().nullable().default(null),
  expected_revision: z.number().int().nonnegative().nullable().default(null),
  payload: z.record(z.string(), z.unknown()),
  idempotency_key: z.string().min(8),
  business_key: z.string().min(1).nullable().default(null),
  sensitivity: Sensitivity.optional(),
  provenance: ProvenanceInput,
};

export interface ToolDef {
  name: string;
  assetType: AssetType;
  operation: WriteOperation;
  description: string;
  payloadSchema: z.ZodTypeAny;
  // 允许调用方切换的写入模式（如 create 工具切 upsert/propose，update 工具切 propose）
  allowedModes?: readonly [WriteOperation, ...WriteOperation[]];
  // 某些 tool 固定 payload 的一部分（如 skill_publish 把 lifecycle 置为 published）
  forcePayload?: Record<string, unknown>;
  forceOperation?: WriteOperation;
}

export function buildToolInputShape(tool: ToolDef) {
  return {
    twin_id: z.string().uuid(),
    asset_id: z.string().uuid().nullable().default(null),
    expected_revision: z.number().int().nonnegative().nullable().default(null),
    payload: tool.payloadSchema,
    idempotency_key: z.string().min(8),
    business_key: z.string().min(1).nullable().default(null),
    sensitivity: Sensitivity.optional(),
    ...(tool.allowedModes ? { mode: z.enum(tool.allowedModes).optional() } : {}),
    provenance: ProvenanceInput,
  };
}

const EmptyArchivePayload = z.record(z.string(), z.unknown()).default({});

const KnowledgeLinkPayload = z.object({
  link: z.object({
    to_asset: z.string().uuid(),
    relation: z.string().min(1),
  }),
  title: z.string().min(1).optional(),
  body: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
});

const ExperienceReflectPayload = z.object({
  reflection: z.string().min(1),
  summary: z.string().min(1).optional(),
  detail: z.string().optional(),
  verified: z.boolean().optional(),
});

const ExperienceFeedbackPayload = z.object({
  feedback: z.string().min(1),
  summary: z.string().min(1).optional(),
  detail: z.string().optional(),
  verified: z.boolean().optional(),
});

const SkillTestSubmitPayload = z.object({
  test_passed: z.boolean(),
  test_report: z.string().optional(),
  name: z.string().min(1).optional(),
  spec: z.string().min(1).optional(),
});

const SkillFeedbackPayload = z.object({
  feedback: z.string().min(1),
  name: z.string().min(1).optional(),
  spec: z.string().min(1).optional(),
});

const SkillPublishPayload = z
  .object({
    test_passed: z.boolean().optional(),
    name: z.string().min(1).optional(),
    spec: z.string().min(1).optional(),
  })
  .default({});

// 17 个写 Tool（规划第 2 节）
export const WRITE_TOOLS: ToolDef[] = [
  // Memory (4)
  {
    name: "memory_create",
    assetType: "memory",
    operation: "create",
    allowedModes: ["create", "upsert", "propose"],
    payloadSchema: MemoryPayload,
    description: "创建记忆资产（可通过 mode='upsert' 按 business_key 幂等更新，或 mode='propose' 提交候选）",
  },
  {
    name: "memory_update",
    assetType: "memory",
    operation: "update",
    allowedModes: ["update", "propose"],
    payloadSchema: MemoryPayload.partial(),
    description: "更新指定记忆（需 asset_id 与 expected_revision；可设 mode='propose' 提交候选）",
  },
  {
    name: "memory_supersede",
    assetType: "memory",
    operation: "supersede",
    payloadSchema: MemoryPayload,
    description: "以新事实替代旧记忆（需 asset_id 与 expected_revision）",
  },
  {
    name: "memory_archive",
    assetType: "memory",
    operation: "archive",
    payloadSchema: EmptyArchivePayload,
    description: "归档记忆资产（需 asset_id 与 expected_revision，payload 可省略）",
  },
  // Knowledge (4)
  {
    name: "knowledge_create",
    assetType: "knowledge",
    operation: "create",
    allowedModes: ["create", "upsert", "propose"],
    payloadSchema: KnowledgePayload,
    description: "创建知识资产（支持 mode='upsert' 或 mode='propose'）",
  },
  {
    name: "knowledge_update",
    assetType: "knowledge",
    operation: "update",
    allowedModes: ["update", "propose"],
    payloadSchema: KnowledgePayload.partial(),
    description: "更新知识资产（需 asset_id 与 expected_revision；支持局部字段与 mode='propose'）",
  },
  {
    name: "knowledge_link",
    assetType: "knowledge",
    operation: "update",
    payloadSchema: KnowledgeLinkPayload,
    description: "建立知识间图式关联（只需传 payload.link={to_asset, relation}，保留原 title/body）",
  },
  {
    name: "knowledge_archive",
    assetType: "knowledge",
    operation: "archive",
    payloadSchema: EmptyArchivePayload,
    description: "归档知识资产（需 asset_id 与 expected_revision，payload 可省略）",
  },
  // Experience (4)
  {
    name: "experience_create",
    assetType: "experience",
    operation: "create",
    allowedModes: ["create", "upsert", "propose"],
    payloadSchema: ExperiencePayload,
    description: "创建经验（ai_proposed 将自动进入待审；支持 mode='upsert' 或 mode='propose'）",
  },
  {
    name: "experience_update",
    assetType: "experience",
    operation: "update",
    allowedModes: ["update", "propose"],
    payloadSchema: ExperiencePayload.partial(),
    description: "更新经验（需 asset_id 与 expected_revision）",
  },
  {
    name: "experience_reflect",
    assetType: "experience",
    operation: "update",
    allowedModes: ["update", "propose"],
    payloadSchema: ExperienceReflectPayload,
    description: "对经验进行反思，写入 reflection 并产生新版本",
  },
  {
    name: "experience_feedback",
    assetType: "experience",
    operation: "update",
    allowedModes: ["update", "propose"],
    payloadSchema: ExperienceFeedbackPayload,
    description: "为经验追加反馈，写入 feedback 并产生新版本",
  },
  // Skill (5)
  {
    name: "skill_create",
    assetType: "skill",
    operation: "create",
    allowedModes: ["create", "upsert", "propose"],
    payloadSchema: SkillPayload,
    description: "创建技能草稿（支持 mode='upsert' 或 mode='propose'）",
  },
  {
    name: "skill_update",
    assetType: "skill",
    operation: "update",
    allowedModes: ["update", "propose"],
    payloadSchema: SkillPayload.partial(),
    description: "更新技能（需 asset_id 与 expected_revision）",
  },
  {
    name: "skill_test_submit",
    assetType: "skill",
    operation: "update",
    payloadSchema: SkillTestSubmitPayload,
    description: "提交技能测试结果（置 lifecycle='tested' 并记录 test_passed / test_report）",
    forcePayload: { lifecycle: "tested" },
  },
  {
    name: "skill_feedback",
    assetType: "skill",
    operation: "update",
    payloadSchema: SkillFeedbackPayload,
    description: "为技能追加反馈，写入 feedback 并产生新版本",
  },
  {
    name: "skill_publish",
    assetType: "skill",
    operation: "update",
    payloadSchema: SkillPublishPayload,
    description: "发布技能（L3 权限，需已通过测试 test_passed=true）",
    forcePayload: { lifecycle: "published" },
  },
];
