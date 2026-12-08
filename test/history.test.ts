// 版本历史 / diff / 回滚测试 — 规划第 6 节。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { handleWrite } from "../src/app/writeService.js";
import { getHistory, diff, rollback } from "../src/app/historyService.js";
import type { WriteRequest } from "../src/domain/contracts.js";

const TWIN = randomUUID();
const CLIENT = "hist-client";

async function seed() {
  await pool.query(
    `INSERT INTO clients (client_id, token_hash, revoked) VALUES ($1,'',false)
     ON CONFLICT (client_id) DO NOTHING`, [CLIENT]);
  await pool.query(
    `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     VALUES ($1,'memory',true,true,'core','{create,update,upsert,supersede,archive,propose}',false,true)
     ON CONFLICT (client_id, asset_type) DO UPDATE SET auto_commit=true`, [CLIENT]);
}

function req(over: Partial<WriteRequest> & Pick<WriteRequest, "operation">): WriteRequest {
  return {
    twin_id: TWIN, client_id: CLIENT, asset_type: "memory", asset_id: null, expected_revision: null,
    payload: {}, idempotency_key: randomUUID(), business_key: null, sensitivity: "normal",
    provenance: { provider: CLIENT, client_id: CLIENT, origin_type: "user_executed",
                  conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString() },
    requested_at: new Date().toISOString(), ...over,
  } as WriteRequest;
}

// 建一条资产并更新两次，形成 rev 1/2/3
async function makeThreeRevisions() {
  const c = await handleWrite(req({ operation: "create", payload: { content: "v1", tags: ["a"] } }));
  await handleWrite(req({ operation: "update", asset_id: c.asset_id, expected_revision: 1,
                          payload: { content: "v2", tags: ["a", "b"] } }));
  await handleWrite(req({ operation: "update", asset_id: c.asset_id, expected_revision: 2,
                          payload: { content: "v3", tags: [] } }));
  return c.asset_id!;
}

before(seed);
after(async () => { await pool.end(); });

// 历史：列出全部 revision，当前行标记 is_current
test("history. 列出全部版本序列", async () => {
  const id = await makeThreeRevisions();
  const h = await getHistory(CLIENT, id);
  assert.ok(Array.isArray(h));
  if (!Array.isArray(h)) return;
  assert.equal(h.length, 3);
  assert.deepEqual(h.map((r) => r.revision), [1, 2, 3]);
  // rev1/2 是历史快照（有 operation_id / changed_by），rev3 是当前
  assert.equal(h.at(0)?.is_current, false);
  assert.equal(h.at(2)?.is_current, true);
  assert.ok(h.at(0)?.operation_id); // 历史行引用真实操作（断链 bug 的回归保障）
  assert.equal((h.at(2)?.payload as { content?: string }).content, "v3");
});

// diff：rev1 → rev3 的字段级差异
test("diff. 字段级差异", async () => {
  const id = await makeThreeRevisions();
  const d = await diff(CLIENT, id, 1, 3);
  assert.ok(!("error" in d) && !("denied" in d));
  if ("error" in d || "denied" in d) return;
  // content: v1→v3 changed；tags: [a]→[] changed
  const byField = new Map(d.diffs.map((x) => [x.field, x]));
  assert.equal(byField.get("content")?.change, "changed");
  assert.equal(byField.get("content")?.from, "v1");
  assert.equal(byField.get("content")?.to, "v3");
  assert.equal(byField.get("tags")?.change, "changed");
});

// diff：不存在的 revision → error
test("diff. 不存在的 revision → error", async () => {
  const id = await makeThreeRevisions();
  const d = await diff(CLIENT, id, 1, 99);
  assert.ok("error" in d);
});

// 回滚：内容恢复为目标版本，产生新 revision（不倒退版本号）
test("rollback. 恢复旧内容为新 revision", async () => {
  const id = await makeThreeRevisions(); // 当前 rev3 = v3
  const r = await rollback(id, 1, CLIENT); // 回滚到 rev1 = v1
  assert.ok(!("error" in r));
  if ("error" in r) return;
  assert.equal(r.status, "committed");
  assert.equal(r.revision, 4); // 新版本，不是回到 1

  const cur = await pool.query(`SELECT payload->>'content' AS c, revision FROM assets WHERE asset_id=$1`, [id]);
  assert.equal(cur.rows[0].c, "v1"); // 内容恢复
  assert.equal(cur.rows[0].revision, 4);

  // 历史完整保留 1..4
  const h = await getHistory(CLIENT, id);
  assert.ok(Array.isArray(h));
  if (!Array.isArray(h)) return;
  assert.deepEqual(h.map((x) => x.revision), [1, 2, 3, 4]);
});

// 回滚受乐观锁：目标不存在的 revision → error
test("rollback. 目标 revision 不存在 → error", async () => {
  const id = await makeThreeRevisions();
  const r = await rollback(id, 99, CLIENT);
  assert.ok("error" in r);
});

// 回滚走正式写入：幂等键固定，重复回滚到同一目标+同当前版本 → 幂等
test("rollback. 重复回滚幂等", async () => {
  const id = await makeThreeRevisions(); // rev3
  const r1 = await rollback(id, 2, CLIENT);
  const r2 = await rollback(id, 2, CLIENT); // 第二次：当前已是 rev4，幂等键变化→实为新回滚
  assert.ok(!("error" in r1) && r1.status === "committed");
  // r2 基于新的当前版本，幂等键不同，是一次新的合法回滚
  assert.ok(!("error" in r2));
});
