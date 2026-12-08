// 审批闭环测试 — P1。验证 approve 真正落库、reject 不落库、审批期版本冲突、幂等。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { handleWrite } from "../src/app/writeService.js";
import { approve, reject, listReviews, getReview } from "../src/app/reviewService.js";
import type { WriteRequest } from "../src/domain/contracts.js";

const TWIN = randomUUID();
const CLIENT = "review-client";

// 该 client 关闭 auto_commit → 所有写入进 pending_review
async function seed() {
  await pool.query(
    `INSERT INTO clients (client_id, token_hash, revoked) VALUES ($1,'',false)
     ON CONFLICT (client_id) DO NOTHING`, [CLIENT]);
  for (const at of ["memory", "knowledge", "experience", "skill"] as const) {
    await pool.query(
      `INSERT INTO client_policies
         (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,true,true,'core','{create,update,upsert,supersede,archive,propose}',true,false)
       ON CONFLICT (client_id, asset_type) DO UPDATE SET auto_commit=false`,
      [CLIENT, at]);
  }
}

function req(over: Partial<WriteRequest> & Pick<WriteRequest, "asset_type" | "operation">): WriteRequest {
  return {
    twin_id: TWIN, client_id: CLIENT, asset_id: null, expected_revision: null,
    payload: {}, idempotency_key: randomUUID(), business_key: null, sensitivity: "normal",
    provenance: {
      provider: CLIENT, client_id: CLIENT, origin_type: "user_executed",
      conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString(),
    },
    requested_at: new Date().toISOString(), ...over,
  } as WriteRequest;
}

before(seed);
after(async () => { await pool.end(); });

// approve：挂起的 create 经批准后真正落库
test("approve. pending create → 批准后资产落库", async () => {
  const p = await handleWrite(
    req({ asset_type: "memory", operation: "create", payload: { content: "待批", tags: [] } }));
  assert.equal(p.status, "pending_review");

  // 批准前库里没有该资产
  const before = await pool.query(
    `SELECT count(*)::int AS n FROM assets WHERE twin_id=$1 AND payload->>'content'='待批'`, [TWIN]);
  assert.equal(before.rows[0].n, 0);

  const out = await approve(p.operation_id, "admin");
  assert.equal(out.resolution, "approved");
  assert.equal(out.result?.status, "committed");

  // 批准后资产真正存在
  const after = await pool.query(
    `SELECT status FROM assets WHERE asset_id=$1`, [out.result?.asset_id]);
  assert.equal(after.rows[0].status, "active");

  // 原挂起操作被推进为 committed
  const op = await pool.query(
    `SELECT status FROM write_operations WHERE operation_id=$1`, [p.operation_id]);
  assert.equal(op.rows[0].status, "committed");

  // 审批记录已决
  const pr = await pool.query(
    `SELECT resolution FROM pending_reviews WHERE operation_id=$1`, [p.operation_id]);
  assert.equal(pr.rows[0].resolution, "approved");
});

// reject：挂起的 create 被拒后不落库
test("reject. pending create → 拒绝后不落库", async () => {
  const p = await handleWrite(
    req({ asset_type: "memory", operation: "create", payload: { content: "将被拒", tags: [] } }));
  assert.equal(p.status, "pending_review");

  const out = await reject(p.operation_id, "admin", "不合规");
  assert.equal(out.resolution, "rejected");
  assert.equal(out.result, null);

  const after = await pool.query(
    `SELECT count(*)::int AS n FROM assets WHERE twin_id=$1 AND payload->>'content'='将被拒'`, [TWIN]);
  assert.equal(after.rows[0].n, 0); // 没有落库

  const op = await pool.query(
    `SELECT status, message FROM write_operations WHERE operation_id=$1`, [p.operation_id]);
  assert.equal(op.rows[0].status, "rejected");
  assert.match(op.rows[0].message, /不合规/);
});

// 重复 approve 幂等：第二次不再执行
test("approve 幂等. 重复批准同一条 → 不重复落库", async () => {
  const p = await handleWrite(
    req({ asset_type: "knowledge", operation: "create", payload: { title: "幂等批准", body: "b", tags: [] } }));
  const out1 = await approve(p.operation_id, "admin");
  const out2 = await approve(p.operation_id, "admin");
  assert.equal(out1.result?.status, "committed");
  assert.equal(out2.result, null); // 第二次识别已决
  assert.match(out2.message, /already resolved/);

  const cnt = await pool.query(
    `SELECT count(*)::int AS n FROM assets WHERE twin_id=$1 AND payload->>'title'='幂等批准'`, [TWIN]);
  assert.equal(cnt.rows[0].n, 1); // 只落一条
});

// 审批期间资产版本已变 → approve 执行时返回 conflict（乐观锁在批准路径同样生效）
test("approve 冲突. 挂起期间资产被改 → 批准时 conflict", async () => {
  // 先建一条 active 资产（用 auto_commit client 直接提交）
  await pool.query(
    `INSERT INTO clients (client_id, token_hash, revoked) VALUES ('auto-c','',false)
     ON CONFLICT DO NOTHING`);
  await pool.query(
    `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     VALUES ('auto-c','memory',true,true,'core','{create,update,upsert,supersede,archive,propose}',false,true)
     ON CONFLICT (client_id, asset_type) DO UPDATE SET auto_commit=true`);

  const base = await handleWrite({
    ...req({ asset_type: "memory", operation: "create", payload: { content: "基线", tags: [] } }),
    client_id: "auto-c",
    provenance: { provider: "auto-c", client_id: "auto-c", origin_type: "user_executed",
                  conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString() },
  });
  assert.equal(base.status, "committed");
  assert.equal(base.revision, 1);

  // review-client 提交一个基于 revision=1 的 update，进 pending
  const p = await handleWrite(
    req({ asset_type: "memory", operation: "update", asset_id: base.asset_id,
          expected_revision: 1, payload: { content: "挂起的改动", tags: [] } }));
  assert.equal(p.status, "pending_review");

  // 审批前，另一个写入把资产改到 revision=2
  await handleWrite({
    ...req({ asset_type: "memory", operation: "update", asset_id: base.asset_id,
             expected_revision: 1, payload: { content: "抢先改动", tags: [] } }),
    client_id: "auto-c",
    provenance: { provider: "auto-c", client_id: "auto-c", origin_type: "user_executed",
                  conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString() },
  });

  // 现在批准挂起的改动：expected_revision=1 已过时 → conflict
  const out = await approve(p.operation_id, "admin");
  assert.equal(out.result?.status, "conflict");

  // 资产内容仍是抢先改动，挂起的改动没覆盖
  const cur = await pool.query(`SELECT payload->>'content' AS c FROM assets WHERE asset_id=$1`, [base.asset_id]);
  assert.equal(cur.rows[0].c, "抢先改动");
});

// 查询：列出未决、按类型过滤、单条详情含请求快照
test("query. 列出待审 + 过滤 + 详情", async () => {
  const qTwin = randomUUID();
  const mk = (over: Partial<WriteRequest> & Pick<WriteRequest, "asset_type" | "operation">) =>
    ({ ...req(over), twin_id: qTwin,
       provenance: { provider: CLIENT, client_id: CLIENT, origin_type: "user_executed" as const,
                     conversation_ref: null, evidence_refs: ["ev-1"], created_at: new Date().toISOString() } });

  const m = await handleWrite(mk({ asset_type: "memory", operation: "create", payload: { content: "待审M", tags: [] } }));
  const k = await handleWrite(mk({ asset_type: "knowledge", operation: "create", payload: { title: "待审K", body: "b", tags: [] } }));
  assert.equal(m.status, "pending_review");
  assert.equal(k.status, "pending_review");

  // 列出该 twin 的全部未决 → 2 条
  const all = await listReviews({ twin_id: qTwin });
  assert.ok(Array.isArray(all));
  if (!Array.isArray(all)) return;
  assert.equal(all.length, 2);

  // 按类型过滤 → 只剩 knowledge
  const onlyK = await listReviews({ twin_id: qTwin, asset_type: "knowledge" });
  assert.ok(Array.isArray(onlyK));
  if (!Array.isArray(onlyK)) return;
  assert.equal(onlyK.length, 1);
  assert.equal(onlyK.at(0)?.operation_id, k.operation_id);

  // 详情含请求快照与证据
  const detail = await getReview(m.operation_id);
  assert.ok(detail && !("denied" in detail));
  if (!detail || "denied" in detail) return;
  assert.equal(detail.asset_type, "memory");
  assert.equal((detail.payload as { content?: string }).content, "待审M");
  assert.equal((detail.provenance as { evidence_refs?: string[] }).evidence_refs?.[0], "ev-1");
  assert.ok(detail.request); // 原始请求快照存在

  // 批准其一后，未决列表少一条；include_resolved 能看到已决的
  await approve(k.operation_id, "admin");
  const pendingNow = await listReviews({ twin_id: qTwin });
  assert.ok(Array.isArray(pendingNow));
  if (!Array.isArray(pendingNow)) return;
  assert.equal(pendingNow.length, 1); // 只剩 memory
  const withResolved = await listReviews({ twin_id: qTwin, include_resolved: true });
  assert.ok(Array.isArray(withResolved));
  if (!Array.isArray(withResolved)) return;
  assert.equal(withResolved.length, 2);
  assert.ok(withResolved.some((r) => r.resolution === "approved"));
});
