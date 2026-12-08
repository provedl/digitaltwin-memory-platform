// Client 管理服务 — 规划第 9 节（注册、Token 轮换、撤销）。
// 注册/轮换返回明文 Token（仅此一次），库里只存 hash。
import { withTransaction } from "../db/pool.js";
import * as repo from "../db/repository.js";
import { generateToken, resetRateLimit } from "./clientAuth.js";

export async function registerClient(input: {
  client_id: string;
  display_name?: string;
  provider?: string;
  rate_limit_per_min?: number;
}): Promise<{ client_id: string; token: string }> {
  const { token, hash } = generateToken();
  await withTransaction(async (tx) => {
    await repo.upsertClient(tx, {
      client_id: input.client_id,
      ...(input.display_name !== undefined ? { display_name: input.display_name } : {}),
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      token_hash: hash,
      ...(input.rate_limit_per_min !== undefined ? { rate_limit_per_min: input.rate_limit_per_min } : {}),
    });
  });
  resetRateLimit(input.client_id);
  return { client_id: input.client_id, token };
}

export async function rotateToken(clientId: string): Promise<{ token: string } | { error: string }> {
  const { token, hash } = generateToken();
  const ok = await withTransaction((tx) => repo.rotateClientToken(tx, clientId, hash));
  if (!ok) return { error: "client not found" };
  resetRateLimit(clientId);
  return { token };
}

export async function revoke(clientId: string): Promise<{ ok: boolean }> {
  const ok = await withTransaction((tx) => repo.revokeClient(tx, clientId));
  return { ok };
}
