// Client 身份与限流 — 规划第 9 节（独立身份、Token 轮换、调用频率限制）。
// Token 校验：Application 层按 token_hash 比对，MCP 层不持有明文校验逻辑。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Token 以 SHA-256 存哈希（不可逆）。生成明文 Token 返回给 client，库里只留 hash。
export function generateToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// 定长、抗时序攻击的哈希比对
export function verifyToken(token: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

// ── 令牌桶限流（按 client，进程内）────────────────────
// rate_limit_per_min 转为每秒补充速率；突发容量 = 每分钟额度。
interface Bucket {
  tokens: number;
  lastRefill: number; // ms
  capacity: number;
  refillPerMs: number;
}

const buckets = new Map<string, Bucket>();

export function checkRateLimit(clientId: string, perMinute: number): boolean {
  if (perMinute <= 0) return true; // 0/负数视为不限
  const now = Date.now();
  let b = buckets.get(clientId);
  if (!b || b.capacity !== perMinute) {
    b = { tokens: perMinute, lastRefill: now, capacity: perMinute, refillPerMs: perMinute / 60000 };
    buckets.set(clientId, b);
  }
  // 补充
  const elapsed = now - b.lastRefill;
  b.tokens = Math.min(b.capacity, b.tokens + elapsed * b.refillPerMs);
  b.lastRefill = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// 测试/运维用：清空某 client 的桶（Token 轮换或重置后）
export function resetRateLimit(clientId: string): void {
  buckets.delete(clientId);
}

// ── 统一身份闸门（读写共用）──────────────────────────
// 校验顺序：存在性/撤销 → token（token_hash 非空时必验）→ 限流。
// 读写路径调用同一函数，保证安全边界对等。
export interface ClientRecord {
  revoked: boolean;
  token_hash: string;
  rate_limit_per_min: number;
}

export type AuthGate =
  | { ok: true }
  | { ok: false; reason: string };

export function authenticateClient(
  client: ClientRecord | null,
  clientId: string,
  token: string | undefined,
  opts: { countRateLimit?: boolean } = {},
): AuthGate {
  if (!client || client.revoked) return { ok: false, reason: "client revoked or unknown" };
  if (client.token_hash) {
    if (!token || !verifyToken(token, client.token_hash)) {
      return { ok: false, reason: "invalid or missing token" };
    }
  }
  // 限流默认计数；只读的轻量探测可传 countRateLimit:false
  if (opts.countRateLimit !== false && !checkRateLimit(clientId, client.rate_limit_per_min)) {
    return { ok: false, reason: "rate limit exceeded" };
  }
  return { ok: true };
}
