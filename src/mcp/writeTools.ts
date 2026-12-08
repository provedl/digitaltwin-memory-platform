// MCP 写 Tools 定义 — 17 个（第 3 节；规划第 2 节 Memory4+Knowledge4+Experience4+Skill5）。
// 每个 Tool = 固定的 (operation, asset_type) + 共享 WriteRequest 入参。
// MCP 层把 Tool 调用翻译为 Application Command，调用 handleWrite，不碰 DB。
import { z } from "zod";
import {
  AssetType,
  OriginType,
  Sensitivity,
  WriteOperation,
} from "../domain/contracts.js";

// Tool 入参的 Zod shape（供 MCP SDK 注册）。payload 为宽松对象，由 Application 层按类型严格校验。
export const toolInputShape = {
  twin_id: z.string().uuid(),
  asset_id: z.string().uuid().nullable().default(null),
  expected_revision: z.number().int().nonnegative().nullable().default(null),
  payload: z.record(z.string(), z.unknown()),
  idempotency_key: z.string().min(8),
  business_key: z.string().min(1).nullable().default(null),
  sensitivity: Sensitivity.default("normal"),
  provenance: z.object({
    provider: z.string().min(1),
    origin_type: OriginType,
    conversation_ref: z.string().nullable().default(null),
    evidence_refs: z.array(z.string()).default([]),
  }),
};

export interface ToolDef {
  name: string;
  assetType: AssetType;
  operation: WriteOperation;
  description: string;
  // 某些 tool 固定 payload 的一部分（如 skill_publish 把 lifecycle 置为 published）
  forcePayload?: Record<string, unknown>;
  forceOperation?: WriteOperation;
}

// 17 个写 Tool（规划第 2 节）
export const WRITE_TOOLS: ToolDef[] = [
  // Memory
  { name: "memory_create", assetType: "memory", operation: "create", description: "创建一条记忆资产" },
  { name: "memory_update", assetType: "memory", operation: "update", description: "更新指定记忆（需 expected_revision）" },
  { name: "memory_supersede", assetType: "memory", operation: "supersede", description: "以新事实替代旧记忆" },
  { name: "memory_archive", assetType: "memory", operation: "archive", description: "归档记忆资产" },
  // Knowledge
  { name: "knowledge_create", assetType: "knowledge", operation: "create", description: "创建知识资产" },
  { name: "knowledge_update", assetType: "knowledge", operation: "update", description: "更新知识资产" },
  { name: "knowledge_link", assetType: "knowledge", operation: "update", description: "建立知识间关联（图式）" },
  { name: "knowledge_archive", assetType: "knowledge", operation: "archive", description: "归档知识资产" },
  // Experience
  { name: "experience_create", assetType: "experience", operation: "create", description: "创建经验（ai_proposed 将进入待审）" },
  { name: "experience_update", assetType: "experience", operation: "update", description: "更新经验" },
  { name: "experience_reflect", assetType: "experience", operation: "update", description: "对经验进行反思，产生新版本" },
  { name: "experience_feedback", assetType: "experience", operation: "update", description: "为经验追加反馈" },
  // Skill
  { name: "skill_create", assetType: "skill", operation: "create", description: "创建技能草稿" },
  { name: "skill_update", assetType: "skill", operation: "update", description: "更新技能" },
  { name: "skill_test_submit", assetType: "skill", operation: "update", description: "提交技能测试结果", forcePayload: { lifecycle: "tested" } },
  { name: "skill_feedback", assetType: "skill", operation: "update", description: "为技能追加反馈" },
  { name: "skill_publish", assetType: "skill", operation: "update", description: "发布技能（L3，需测试通过）", forcePayload: { lifecycle: "published" } },
];
