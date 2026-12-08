// 权限分级 L1/L2/L3 — 对应 IMPLEMENTATION-PLAN.md 第 4 节 / 规划第 4 节。
// 判级只认【写权限】，读权限绝不隐含写权限（规划第 80 行）。
import type {
  AssetType,
  Sensitivity,
  WriteOperation,
} from "./contracts.js";

// 运行时 client_policies 表的一行（按 client + asset_type）
export interface ClientPolicy {
  client_id: string;
  asset_type: AssetType;
  can_read: boolean;
  can_write: boolean;
  max_sensitivity: Sensitivity;
  allowed_ops: WriteOperation[];
  can_publish_skill: boolean;
  auto_commit: boolean;
}

export type Level = "L1" | "L2" | "L3";

export interface AuthDecision {
  allowed: boolean;
  level: Level;
  // 即便 allowed，也可能因为级别/策略需要人工审批
  requiresReview: boolean;
  reason: string;
}

const SENS_RANK: Record<Sensitivity, number> = {
  normal: 0,
  core: 1,
  sensitive: 2,
};

// 取两个敏感级中的较高者（用于修改已有资产时防止通过传低 sensitivity 越权绕过 L3）
export function maxSensitivity(a: Sensitivity, b: Sensitivity): Sensitivity {
  return SENS_RANK[a] >= SENS_RANK[b] ? a : b;
}

export interface AuthInput {
  operation: WriteOperation;
  assetType: AssetType;
  sensitivity: Sensitivity;
  isExisting: boolean; // 是否修改已有资产
  skillPublish: boolean; // 是否 skill 发布动作
  aiProposed: boolean; // provenance.origin_type === 'ai_proposed'
}

// 判级规则（第 4 节）：
//  L3：core 画像改/删、Skill 发布、sensitive 数据
//  L2：改已有资产、重要经验更新
//  L1：普通 create/link
export function classifyLevel(input: AuthInput): Level {
  if (
    input.skillPublish ||
    input.sensitivity === "sensitive" ||
    (input.sensitivity === "core" &&
      (input.isExisting || input.operation === "archive"))
  ) {
    return "L3";
  }
  if (input.isExisting || input.operation === "supersede") {
    return "L2";
  }
  return "L1";
}

export function authorize(
  policy: ClientPolicy | undefined,
  input: AuthInput,
): AuthDecision {
  const level = classifyLevel(input);

  if (!policy || !policy.can_write) {
    return { allowed: false, level, requiresReview: false, reason: "no write permission for asset_type" };
  }
  if (!policy.allowed_ops.includes(input.operation)) {
    return { allowed: false, level, requiresReview: false, reason: `operation '${input.operation}' not allowed` };
  }
  // 可写敏感上限
  if (SENS_RANK[input.sensitivity] > SENS_RANK[policy.max_sensitivity]) {
    return { allowed: false, level, requiresReview: false, reason: "sensitivity exceeds client max" };
  }
  // L3 的 skill 发布需独立授权位
  if (level === "L3" && input.skillPublish && !policy.can_publish_skill) {
    return { allowed: false, level, requiresReview: false, reason: "no L3 skill-publish permission" };
  }

  // 走到这里表示【有权限】。是否需要人工审批：
  //  - propose：显式候选变更 → 必审
  //  - ai_proposed 经验：防污染 → 必审
  //  - L3：高敏感 → 必审
  //  - L2：策略未开 auto_commit → 审；开了 → 直接提交
  //  - L1：auto_commit 开 → 直接提交；否则审
  // L3 已在上面单独处理；L1/L2 只看 auto_commit 开关，故此处合并为 !auto_commit。
  const requiresReview =
    input.operation === "propose" ||
    input.aiProposed ||
    level === "L3" ||
    !policy.auto_commit;

  const reason =
    input.operation === "propose"
      ? "propose: candidate change"
      : input.aiProposed
        ? "ai_proposed: unverified experience"
        : level === "L3"
          ? "L3: sensitive/core/skill-publish"
          : requiresReview
            ? `${level}: auto_commit disabled`
            : `${level}: auto commit`;

  return { allowed: true, level, requiresReview, reason };
}
