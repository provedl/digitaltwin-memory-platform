// 领域事件类型 — 对应 IMPLEMENTATION-PLAN.md 第 6 节 / 规划第 8 节。
// 事件由 Application Layer 在写入事务内落 outbox，relay 投递给 Learning / Evolution Engine。
import type { AssetType, WriteOperation } from "./contracts.js";

export const EVENT_TYPES = [
  "MemoryCreated",
  "MemoryUpdated",
  "KnowledgeCreated",
  "KnowledgeUpdated",
  "ExperienceCreated",
  "ExperienceUpdated",
  "SkillProposed",
  "SkillVersionCreated",
  "SkillPublished",
  "AssetConflictDetected",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

// 由 (asset_type, operation, 实际落库动作) 推导出领域事件名
export function eventTypeFor(
  assetType: AssetType,
  operation: WriteOperation,
  opts: { skillPublished?: boolean; isCreate?: boolean; isPendingProposal?: boolean } = {},
): EventType | null {
  if (assetType === "skill") {
    if (opts.isPendingProposal) return "SkillProposed";
    if (opts.skillPublished) return "SkillPublished";
    if (operation === "propose" && opts.isCreate === undefined) return "SkillProposed";
    return "SkillVersionCreated";
  }
  const created = opts.isCreate ?? operation === "create";
  switch (assetType) {
    case "memory":
      return created ? "MemoryCreated" : "MemoryUpdated";
    case "knowledge":
      return created ? "KnowledgeCreated" : "KnowledgeUpdated";
    case "experience":
      return created ? "ExperienceCreated" : "ExperienceUpdated";
    default:
      return null;
  }
}
