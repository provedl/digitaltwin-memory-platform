// Client 身份 / Token / 限流测试 — 规划第 9 节。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { handleWrite } from "../src/app/writeService.js";
import * as read from "../src/app/readService.js";
import { registerClient, rotateToken, revoke } from "../src/app/clientService.js";
import { resetRateLimit } from "../src/app/clientAuth.js";
import type { WriteRequest } from "../src/domain/contracts.js";

const TWIN = randomUUID();

async function grantMemoryWrite(clientId: string) {
  await pool.query(
    `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     VALUES ($1,'memory',true,true,'core','{create,update,upsert,supersede,archive,propose}',false,true)
     ON CONFLICT (client_id, asset_type) DO UPDATE SET can_write=true, auto_commit=true`, [clientId]);
}

function w(clientId: string, over: Partial<WriteRequest> = {}): WriteRequest {
  return {
    twin_id: TWIN, client_id: clientId, asset_type: "memory", asset_id: null, expected_revision: null,
    operation: "create", payload: { content: "x", tags: [] },
    idempotency_key: randomUUID(), business_key: null, sensitivity: "normal",
    provenance: { provider: clientId, client_id: clientId, origin_type: "user_executed",
                  conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString() },
    requested_at: new Date().toISOString(), ...over,
  } as WriteRequest;
}

after(async () => { await pool.end(); });

// 注册后：正确 token 通过，错误/缺失 token 被拒
test("token. 正确通过 / 错误与缺失被拒", async () => {
  const id = "auth-" + randomUUID().slice(0, 8);
  const { token } = await registerClient({ client_id: id, provider: "test" });
  await grantMemoryWrite(id);

  const ok = await handleWrite(w(id), { token });
  assert.equal(ok.status, "committed");

  const bad = await handleWrite(w(id), { token: "wrong-token" });
  assert.equal(bad.status, "rejected");
  assert.match(bad.message, /token/);

  const missing = await handleWrite(w(id), {}); // 无 token
  assert.equal(missing.status, "rejected");
  assert.match(missing.message, /token/);
});

// Token 轮换：旧 token 失效，新 token 生效
test("token 轮换. 旧失效新生效", async () => {
  const id = "rot-" + randomUUID().slice(0, 8);
  const { token: oldToken } = await registerClient({ client_id: id });
  await grantMemoryWrite(id);

  const ok1 = await handleWrite(w(id), { token: oldToken });
  assert.equal(ok1.status, "committed");

  const r = await rotateToken(id);
  assert.ok(!("error" in r));
  if ("error" in r) return;

  // 旧 token 现在失效
  const withOld = await handleWrite(w(id), { token: oldToken });
  assert.equal(withOld.status, "rejected");

  // 新 token 生效
  const withNew = await handleWrite(w(id), { token: r.token });
  assert.equal(withNew.status, "committed");
});

// 撤销：撤销后任何 token 都写不了
test("撤销. 撤销后写入被拒", async () => {
  const id = "rev-" + randomUUID().slice(0, 8);
  const { token } = await registerClient({ client_id: id });
  await grantMemoryWrite(id);
  assert.equal((await handleWrite(w(id), { token })).status, "committed");

  await revoke(id);
  const after = await handleWrite(w(id), { token });
  assert.equal(after.status, "rejected");
  assert.match(after.message, /revoked/);
});

// 限流：超过每分钟额度 → rejected
test("限流. 超额度被拒", async () => {
  const id = "rl-" + randomUUID().slice(0, 8);
  const { token } = await registerClient({ client_id: id, rate_limit_per_min: 3 });
  await grantMemoryWrite(id);
  resetRateLimit(id); // 确保桶从满额开始

  const results: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await handleWrite(w(id), { token });
    results.push(r.status);
  }
  // 容量 3：前 3 次应 committed，之后至少有 rejected(rate limit)
  const committed = results.filter((s) => s === "committed").length;
  const limited = results.filter((s) => s === "rejected").length;
  assert.ok(committed <= 3, `committed=${committed} 应 ≤3`);
  assert.ok(limited >= 1, `应有被限流的请求，实际 ${JSON.stringify(results)}`);
});

// 读路径 token 对等：带 token_hash 的 client 读资产，缺 token → denied；带对的 token → 通过
test("读路径. token 校验与写路径对等", async () => {
  const id = "rd-" + randomUUID().slice(0, 8);
  const { token } = await registerClient({ client_id: id });
  await grantMemoryWrite(id);
  await pool.query(
    `UPDATE client_policies SET can_read=true WHERE client_id=$1 AND asset_type='memory'`, [id]);

  // 先带正确 token 写一条
  const c = await handleWrite(w(id), { token });
  assert.equal(c.status, "committed");

  // 读：缺 token → denied(token)
  const noTok = await read.readAsset(id, c.asset_id!, {});
  assert.ok("denied" in noTok);
  if ("denied" in noTok) assert.match(noTok.reason, /token/);

  // 读：错误 token → denied
  const badTok = await read.readAsset(id, c.asset_id!, { token: "nope" });
  assert.ok("denied" in badTok);

  // 读：正确 token → 返回资产
  const okTok = await read.readAsset(id, c.asset_id!, { token });
  assert.ok(!("denied" in okTok));
});
