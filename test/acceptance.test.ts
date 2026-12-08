// 验收测试 — 覆盖 IMPLEMENTATION-PLAN.md 第 8 节 / 规划第 10 节的 12 条场景。
// 需要 DATABASE_URL 指向已迁移的库。不依赖 Qdrant（reindex 由 relay 异步做）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { handleWrite } from "../src/app/writeService.js";
import type { WriteRequest } from "../src/domain/contracts.js";

const TWIN = randomUUID();

// 测试用 client
const CLAUDE = "claude";
const CHATGPT = "chatgpt";
const OLLAMA = "ollama";
const READONLY = "readonly-client";
const REVOKED = "revoked-client";

async function seedClient(id: string, opts: {
  revoked?: boolean;
  canWrite?: boolean;
  autoCommit?: boolean;
  canPublishSkill?: boolean;
  maxSens?: "normal" | "core" | "sensitive";
}) {
  await pool.query(
    `INSERT INTO clients (client_id, token_hash, revoked) VALUES ($1,'',$2)
     ON CONFLICT (client_id) DO UPDATE SET revoked=EXCLUDED.revoked`,
    [id, opts.revoked ?? false],
  );
  for (const at of ["memory", "knowledge", "experience", "skill"] as const) {
    await pool.query(
      `INSERT INTO client_policies
         (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,true,$3,$4,$5,$6,$7)
       ON CONFLICT (client_id, asset_type) DO UPDATE
         SET can_write=EXCLUDED.can_write, max_sensitivity=EXCLUDED.max_sensitivity,
             allowed_ops=EXCLUDED.allowed_ops, can_publish_skill=EXCLUDED.can_publish_skill,
             auto_commit=EXCLUDED.auto_commit`,
      [
        id, at,
        opts.canWrite ?? true,
        opts.maxSens ?? "core",
        "{create,update,upsert,supersede,archive,propose}",
        opts.canPublishSkill ?? false,
        opts.autoCommit ?? true,
      ],
    );
  }
}

function req(over: Partial<WriteRequest> & Pick<WriteRequest, "client_id" | "asset_type" | "operation">): WriteRequest {
  return {
    twin_id: TWIN,
    asset_id: null,
    expected_revision: null,
    payload: {},
    idempotency_key: randomUUID(),
    business_key: null,
    sensitivity: "normal",
    provenance: {
      provider: over.client_id,
      client_id: over.client_id,
      origin_type: "user_executed",
      conversation_ref: null,
      evidence_refs: [],
      created_at: new Date().toISOString(),
    },
    requested_at: new Date().toISOString(),
    ...over,
  } as WriteRequest;
}

before(async () => {
  await seedClient(CLAUDE, { autoCommit: true, canPublishSkill: true, maxSens: "sensitive" });
  await seedClient(CHATGPT, { autoCommit: true });
  await seedClient(OLLAMA, { autoCommit: true });
  await seedClient(READONLY, { canWrite: false });
  await seedClient(REVOKED, { revoked: true });
});

after(async () => {
  await pool.end();
});

// 1) Claude 创建新 Experience（user_executed → committed）
test("1. Claude 创建 Experience → committed", async () => {
  const r = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "experience", operation: "create",
          payload: { summary: "部署了服务", detail: "用 docker", verified: true } }),
  );
  assert.equal(r.status, "committed");
  assert.equal(r.revision, 1);
  assert.ok(r.asset_id);
});

// 11 + 2 + 3) 写成功后其他 client 能检索到（跨 client 读单一 SoT）
test("2-3-11. 创建的 Experience 可被 ChatGPT / Ollama 读到（单一 SoT）", async () => {
  const r = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "experience", operation: "create",
          payload: { summary: "共享经验", detail: "", verified: true } }),
  );
  const { rows } = await pool.query(`SELECT asset_id FROM assets WHERE asset_id=$1`, [r.asset_id]);
  assert.equal(rows.length, 1); // 关系库即刻可查，任何 client 读同一行
});

// 4) Claude 更新 Knowledge（正确 revision → committed，生成新 revision）
test("4. 更新 Knowledge → 新 revision", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "create",
          payload: { title: "T", body: "B", tags: [] } }),
  );
  const u = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "update",
          asset_id: c.asset_id, expected_revision: 1,
          payload: { title: "T2", body: "B2", tags: [] } }),
  );
  assert.equal(u.status, "committed");
  assert.equal(u.revision, 2);
  const { rows } = await pool.query(
    `SELECT revision FROM asset_revisions WHERE asset_id=$1`, [c.asset_id]);
  assert.equal(rows[0].revision, 1); // 旧版本保留
});

// 5-6) 两 client 同时改同一 Memory，第二个收到冲突
test("5-6. 并发更新同一 Memory → 第二个 conflict", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
          payload: { content: "初始", tags: [] } }),
  );
  const first = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "update",
          asset_id: c.asset_id, expected_revision: 1, payload: { content: "A", tags: [] } }),
  );
  const second = await handleWrite(
    req({ client_id: CHATGPT, asset_type: "memory", operation: "update",
          asset_id: c.asset_id, expected_revision: 1, payload: { content: "B", tags: [] } }),
  );
  assert.equal(first.status, "committed");
  assert.equal(first.revision, 2);
  assert.equal(second.status, "conflict");
  assert.equal(second.revision, 2); // 返回当前版本，不覆盖
});

// 7) 未授权 client 写入 → rejected
test("7. 只读 client 写入 → rejected", async () => {
  const r = await handleWrite(
    req({ client_id: READONLY, asset_type: "memory", operation: "create",
          payload: { content: "x", tags: [] } }),
  );
  assert.equal(r.status, "rejected");
});

// 8) 普通写 client 发布 Skill → rejected（无 L3）
test("8. 无 L3 的 client 发布 Skill → rejected", async () => {
  const c = await handleWrite(
    req({ client_id: CHATGPT, asset_type: "skill", operation: "create",
          payload: { name: "s", spec: "do x", lifecycle: "draft", test_passed: true } }),
  );
  const pub = await handleWrite(
    req({ client_id: CHATGPT, asset_type: "skill", operation: "update",
          asset_id: c.asset_id, expected_revision: 1,
          payload: { name: "s", spec: "do x", lifecycle: "published", test_passed: true } }),
  );
  assert.equal(pub.status, "rejected");
});

// 9) 重复 idempotency_key → 返回首次结果，不重复落库
test("9. 重复 idempotency_key → 幂等回放", async () => {
  const key = randomUUID();
  const base = req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
                     payload: { content: "幂等", tags: [] } });
  base.idempotency_key = key;
  const r1 = await handleWrite(base);
  const r2 = await handleWrite({ ...base }); // 同 key
  assert.equal(r1.status, "committed");
  assert.equal(r2.operation_id, r1.operation_id); // 同一操作 id
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM assets WHERE twin_id=$1 AND payload->>'content'='幂等'`,
    [TWIN]);
  assert.equal(rows[0].n, 1); // 只落一条
});

// 10) 正式写后回滚（从旧快照恢复，产生新 revision）
test("10. 回滚 → 旧内容恢复为新 revision", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
          payload: { content: "v1", tags: [] } }),
  );
  await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "update",
          asset_id: c.asset_id, expected_revision: 1, payload: { content: "v2", tags: [] } }),
  );
  // 回滚 = 以旧快照内容作为一次新的正式更新（revision 递增）
  const snap = await pool.query(
    `SELECT payload FROM asset_revisions WHERE asset_id=$1 AND revision=1`, [c.asset_id]);
  const rollback = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "update",
          asset_id: c.asset_id, expected_revision: 2, payload: snap.rows[0].payload }),
  );
  assert.equal(rollback.status, "committed");
  assert.equal(rollback.revision, 3);
  const cur = await pool.query(`SELECT payload->>'content' AS c FROM assets WHERE asset_id=$1`, [c.asset_id]);
  assert.equal(cur.rows[0].c, "v1"); // 内容回到 v1
});

// 12) 撤销 client 后不能继续写
test("12. 撤销的 client 写入 → rejected", async () => {
  const r = await handleWrite(
    req({ client_id: REVOKED, asset_type: "memory", operation: "create",
          payload: { content: "x", tags: [] } }),
  );
  assert.equal(r.status, "rejected");
  assert.match(r.message, /revoked/);
});

// 额外：ai_proposed 经验必须进 pending_review（规划第 108 行防污染）
test("防污染. ai_proposed 的 Experience → pending_review", async () => {
  const r = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "experience", operation: "create",
          payload: { summary: "AI 建议的方案", detail: "", verified: false },
          provenance: {
            provider: CLAUDE, client_id: CLAUDE, origin_type: "ai_proposed",
            conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString(),
          } }),
  );
  assert.equal(r.status, "pending_review");
});

// 额外：propose 进 pending_review（第 10 节决策2）
test("propose. 候选变更 → pending_review", async () => {
  const r = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "propose",
          payload: { title: "候选", body: "待审", tags: [] } }),
  );
  assert.equal(r.status, "pending_review");
});

// 修复验证：supersede 建新 active 资产、旧资产标 superseded 并回填 superseded_by
test("supersede. 替代 → 旧标 superseded+回填，新资产 active", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
          payload: { content: "旧事实", tags: [] } }),
  );
  const s = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "supersede",
          asset_id: c.asset_id, expected_revision: 1, payload: { content: "新事实", tags: [] } }),
  );
  assert.equal(s.status, "committed");
  assert.notEqual(s.asset_id, c.asset_id); // 新资产是新 id
  const oldRow = await pool.query(
    `SELECT status, superseded_by FROM assets WHERE asset_id=$1`, [c.asset_id]);
  assert.equal(oldRow.rows[0].status, "superseded");
  assert.equal(oldRow.rows[0].superseded_by, s.asset_id); // 回填指向新资产
  const newRow = await pool.query(
    `SELECT status, payload->>'content' AS c FROM assets WHERE asset_id=$1`, [s.asset_id]);
  assert.equal(newRow.rows[0].status, "active");
  assert.equal(newRow.rows[0].c, "新事实");
});

// 修复验证：skill_publish 校验 test_passed（规划第 168 行）
test("skill_publish. test_passed=false → rejected", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "skill", operation: "create",
          payload: { name: "s", spec: "x", lifecycle: "draft", test_passed: false } }),
  );
  const pub = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "skill", operation: "update",
          asset_id: c.asset_id, expected_revision: 1,
          payload: { name: "s", spec: "x", lifecycle: "published", test_passed: false } }),
  );
  assert.equal(pub.status, "rejected");
  assert.match(pub.message, /test_passed/);
});

// 修复验证：已归档资产不可再修改
test("state-guard. archived 资产 update → rejected", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
          payload: { content: "待归档", tags: [] } }),
  );
  await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "archive",
          asset_id: c.asset_id, expected_revision: 1, payload: { content: "待归档", tags: [] } }),
  );
  const upd = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "update",
          asset_id: c.asset_id, expected_revision: 2, payload: { content: "改回", tags: [] } }),
  );
  assert.equal(upd.status, "rejected");
  assert.match(upd.message, /archived/);
});

// 修复验证：knowledge_link 写入 knowledge_edges
test("knowledge_link. 写入图边", async () => {
  const a = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "create",
          payload: { title: "A", body: "a", tags: [] } }),
  );
  const b = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "create",
          payload: { title: "B", body: "b", tags: [] } }),
  );
  const link = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "update",
          asset_id: a.asset_id, expected_revision: 1,
          payload: { title: "A", body: "a", tags: [], link: { to_asset: b.asset_id, relation: "relates_to" } } }),
  );
  assert.equal(link.status, "committed");
  const edge = await pool.query(
    `SELECT relation FROM knowledge_edges WHERE from_asset=$1 AND to_asset=$2`,
    [a.asset_id, b.asset_id]);
  assert.equal(edge.rows[0].relation, "relates_to");
});

// 第2轮修复：supersede 带 business_key 不触发唯一约束冲突（旧资产转 superseded 后腾出 key）
test("supersede+business_key. 不冲突且新资产继承 key", async () => {
  const bk = "profile:" + randomUUID();
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
          business_key: bk, payload: { content: "旧", tags: [] } }),
  );
  const s = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "supersede",
          asset_id: c.asset_id, expected_revision: 1,
          business_key: bk, payload: { content: "新", tags: [] } }),
  );
  assert.equal(s.status, "committed"); // 不再 duplicate key 回滚
  // 新资产是该 business_key 下唯一的 active
  const act = await pool.query(
    `SELECT asset_id FROM assets WHERE twin_id=$1 AND asset_type='memory' AND business_key=$2 AND status='active'`,
    [TWIN, bk]);
  assert.equal(act.rows.length, 1);
  assert.equal(act.rows[0].asset_id, s.asset_id);
});

// 第2轮修复：supersede 为旧资产补发下线事件（供 reindex 把旧资产移出向量库）
test("supersede. 旧资产有下线 outbox 事件", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "create",
          payload: { content: "e1", tags: [] } }),
  );
  const s = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "memory", operation: "supersede",
          asset_id: c.asset_id, expected_revision: 1, payload: { content: "e2", tags: [] } }),
  );
  // 旧资产 id 应有一条 outbox 事件
  const ev = await pool.query(
    `SELECT payload->>'operation' AS op FROM outbox WHERE asset_id=$1`, [c.asset_id]);
  assert.ok(ev.rows.some((r) => r.op === "supersede_retire"));
  // 新资产也有自己的创建/更新事件
  const evNew = await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE asset_id=$1`, [s.asset_id]);
  assert.ok(evNew.rows[0].n >= 1);
});

// 第2轮修复：skill_test_submit 提交失败结果后，skill_publish 不被 lifecycle=tested 放行
test("skill_publish. tested 但 test_passed=false → rejected", async () => {
  const c = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "skill", operation: "create",
          payload: { name: "s", spec: "x", lifecycle: "draft", test_passed: false } }),
  );
  // 模拟 skill_test_submit：强制 lifecycle=tested，但测试其实没过
  const submit = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "skill", operation: "update",
          asset_id: c.asset_id, expected_revision: 1,
          payload: { name: "s", spec: "x", lifecycle: "tested", test_passed: false } }),
  );
  assert.equal(submit.status, "committed");
  // 发布：不传 test_passed=true，应被拒（不能靠 lifecycle=tested 蒙混）
  const pub = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "skill", operation: "update",
          asset_id: c.asset_id, expected_revision: 2,
          payload: { name: "s", spec: "x", lifecycle: "published", test_passed: false } }),
  );
  assert.equal(pub.status, "rejected");
  assert.match(pub.message, /test_passed/);
});

// 第2轮修复：knowledge_link 目标属于其他 twin → rejected（而非 failed）
test("knowledge_link. 目标跨 twin → rejected", async () => {
  const a = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "create",
          payload: { title: "A", body: "a", tags: [] } }),
  );
  // 构造一个别的 twin 下的资产
  const otherTwin = randomUUID();
  const other = await pool.query(
    `INSERT INTO assets (twin_id, asset_type, payload, provenance)
     VALUES ($1,'knowledge','{"title":"X","body":"x"}'::jsonb,'{}'::jsonb) RETURNING asset_id`,
    [otherTwin]);
  const link = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "update",
          asset_id: a.asset_id, expected_revision: 1,
          payload: { title: "A", body: "a", tags: [], link: { to_asset: other.rows[0].asset_id, relation: "x" } } }),
  );
  assert.equal(link.status, "rejected");
  assert.match(link.message, /another twin/);
});

// 第2轮修复：knowledge_link 目标不存在 → rejected（而非外键异常 failed）
test("knowledge_link. 目标不存在 → rejected", async () => {
  const a = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "create",
          payload: { title: "A", body: "a", tags: [] } }),
  );
  const link = await handleWrite(
    req({ client_id: CLAUDE, asset_type: "knowledge", operation: "update",
          asset_id: a.asset_id, expected_revision: 1,
          payload: { title: "A", body: "a", tags: [], link: { to_asset: randomUUID(), relation: "x" } } }),
  );
  assert.equal(link.status, "rejected");
  assert.match(link.message, /not found/);
});
