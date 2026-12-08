// Code Review 10 项修复的专项回归测试。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { handleWrite } from "../src/app/writeService.js";
import * as read from "../src/app/readService.js";
import { rollback } from "../src/app/historyService.js";
import { approve, listReviews, getReview } from "../src/app/reviewService.js";
import { registerClient, revoke } from "../src/app/clientService.js";
import { resetRateLimit } from "../src/app/clientAuth.js";
import { pumpOnce } from "../src/app/outboxRelay.js";
import type { WriteRequest } from "../src/domain/contracts.js";

const TWIN = randomUUID();
const ADMIN = "fix-admin";
const LOW_CLIENT = "fix-normal-only";
const MEM_READER = "fix-mem-reader";

async function seed() {
  for (const id of [ADMIN, LOW_CLIENT, MEM_READER]) {
    await pool.query(
      `INSERT INTO clients (client_id, token_hash, revoked) VALUES ($1,'',false)
       ON CONFLICT (client_id) DO UPDATE SET token_hash='', revoked=false`,
      [id],
    );
  }
  for (const at of ["memory", "knowledge", "experience", "skill"] as const) {
    await pool.query(
      `INSERT INTO client_policies
         (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,true,true,'sensitive','{create,update,upsert,supersede,archive,propose}',true,true)
       ON CONFLICT (client_id, asset_type) DO UPDATE
         SET can_read=true, can_write=true, max_sensitivity='sensitive',
             allowed_ops='{create,update,upsert,supersede,archive,propose}',
             can_publish_skill=true, auto_commit=true`,
      [ADMIN, at],
    );
    await pool.query(
      `INSERT INTO client_policies
         (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,true,true,'normal','{create,update,upsert,supersede,archive,propose}',false,true)
       ON CONFLICT (client_id, asset_type) DO UPDATE
         SET can_read=true, can_write=true, max_sensitivity='normal',
             allowed_ops='{create,update,upsert,supersede,archive,propose}',
             can_publish_skill=false, auto_commit=true`,
      [LOW_CLIENT, at],
    );
    await pool.query(
      `INSERT INTO client_policies
         (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,$3,false,'normal','{}',false,false)
       ON CONFLICT (client_id, asset_type) DO UPDATE
         SET can_read=$3, can_write=false`,
      [MEM_READER, at, at === "memory"],
    );
  }
}

function mkReq(
  over: Partial<WriteRequest> & Pick<WriteRequest, "client_id" | "asset_type" | "operation">,
): WriteRequest {
  return {
    twin_id: TWIN,
    asset_id: null,
    expected_revision: null,
    payload: {},
    idempotency_key: randomUUID(),
    business_key: null,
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

before(seed);
after(async () => {
  await pool.end();
});

// 1) 敏感级防越权 + 防默认静默降级
test("fix-1. 低敏感级 client 不能通过传 normal 越权改/归档 core 资产；未传 sensitivity 不静默降级", async () => {
  const coreMem = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "create",
      sensitivity: "core",
      payload: { content: "核心画像", tags: [] },
    }),
  );
  assert.equal(coreMem.status, "committed");

  // max_sensitivity=normal 的 client 传 sensitivity='normal' 试图修改 core 资产 → rejected
  const escalateUpd = await handleWrite(
    mkReq({
      client_id: LOW_CLIENT,
      asset_type: "memory",
      operation: "update",
      asset_id: coreMem.asset_id,
      expected_revision: 1,
      sensitivity: "normal",
      payload: { content: "越权篡改", tags: [] },
    }),
  );
  assert.equal(escalateUpd.status, "rejected");
  assert.match(escalateUpd.message, /sensitivity/);

  // 试图 archive 同样被拒
  const escalateArch = await handleWrite(
    mkReq({
      client_id: LOW_CLIENT,
      asset_type: "memory",
      operation: "archive",
      asset_id: coreMem.asset_id,
      expected_revision: 1,
      payload: {},
    }),
  );
  assert.equal(escalateArch.status, "rejected");

  // ADMIN 不传 sensitivity 更新 core 资产 → 走 L3 pending_review，批准后 sensitivity 仍保持 core
  const adminUpd = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "update",
      asset_id: coreMem.asset_id,
      expected_revision: 1,
      payload: { content: "核心画像v2" },
    }),
  );
  assert.equal(adminUpd.status, "pending_review");
  const approved = await approve(adminUpd.operation_id, "reviewer");
  assert.equal(approved.result?.status, "committed");

  const row = await pool.query(`SELECT sensitivity::text, payload->>'content' AS c FROM assets WHERE asset_id=$1`, [
    coreMem.asset_id,
  ]);
  assert.equal(row.rows[0].sensitivity, "core");
  assert.equal(row.rows[0].c, "核心画像v2");
});

// 2) upsert：缺 business_key 报错；命中更新发 Updated；archive/supersede 后可继续 upsert
test("fix-2. upsert 在 archive 与 supersede 后正常落库且事件类型准确", async () => {
  const noBk = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "upsert",
      business_key: null,
      payload: { content: "无键", tags: [] },
    }),
  );
  assert.equal(noBk.status, "rejected");

  const bk = "pref:" + randomUUID();
  const u1 = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "upsert",
      business_key: bk,
      payload: { content: "v1", tags: [] },
    }),
  );
  assert.equal(u1.status, "committed");
  assert.equal(u1.revision, 1);

  // 再次 upsert 同一 key → 更新已有 active 资产（rev 2），且事件是 MemoryUpdated 而非 MemoryCreated
  const u2 = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "upsert",
      business_key: bk,
      payload: { content: "v2" },
    }),
  );
  assert.equal(u2.status, "committed");
  assert.equal(u2.asset_id, u1.asset_id);
  assert.equal(u2.revision, 2);
  const evU2 = await pool.query(`SELECT event_type FROM outbox WHERE operation_id=$1`, [u2.operation_id]);
  assert.equal(evU2.rows[0].event_type, "MemoryUpdated");

  // archive 后再 upsert 同一 key → 新建 active 资产，不被死记录阻塞
  const arch = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "archive",
      asset_id: u1.asset_id,
      expected_revision: 2,
      payload: {},
    }),
  );
  assert.equal(arch.status, "committed");

  const u3 = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "upsert",
      business_key: bk,
      payload: { content: "归档后重生", tags: [] },
    }),
  );
  assert.equal(u3.status, "committed");
  assert.notEqual(u3.asset_id, u1.asset_id);
  assert.equal(u3.revision, 1);

  // supersede 后再 upsert 同一 key → 命中新的 active 资产更新到 rev 2
  const sup = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "supersede",
      asset_id: u3.asset_id,
      expected_revision: 1,
      payload: { content: "替代版v1", tags: [] },
    }),
  );
  assert.equal(sup.status, "committed");

  const u4 = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "upsert",
      business_key: bk,
      payload: { content: "替代版v2" },
    }),
  );
  assert.equal(u4.status, "committed");
  assert.equal(u4.asset_id, sup.asset_id);
  assert.equal(u4.revision, 2);
});

// 3) rollback 携带真实注册 Token 通过，缺 Token 被拒
test("fix-3. 注册带 token_hash 的 client 调用 rollback 透传 token 正常回滚", async () => {
  const cid = "rb-tok-" + randomUUID().slice(0, 8);
  const { token } = await registerClient({ client_id: cid, provider: "test" });
  await pool.query(
    `INSERT INTO client_policies
       (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     VALUES ($1,'memory',true,true,'core','{create,update,upsert,supersede,archive,propose}',false,true)`,
    [cid],
  );

  const c = await handleWrite(
    mkReq({ client_id: cid, asset_type: "memory", operation: "create", payload: { content: "初版", tags: [] } }),
    { token },
  );
  await handleWrite(
    mkReq({
      client_id: cid,
      asset_type: "memory",
      operation: "update",
      asset_id: c.asset_id,
      expected_revision: 1,
      payload: { content: "二版" },
    }),
    { token },
  );

  // 缺 token 回滚被拒
  const deniedRb = await rollback(c.asset_id!, 1, cid);
  assert.ok(!("error" in deniedRb) && deniedRb.status === "rejected");

  // 带正确 token 回滚成功到 rev 3
  const okRb = await rollback(c.asset_id!, 1, cid, { token });
  assert.ok(!("error" in okRb));
  if (!("error" in okRb)) {
    assert.equal(okRb.status, "committed");
    assert.equal(okRb.revision, 3);
  }
});

// 4 & 6 & 8) propose 修改已有资产审批通过原位更新；新建 propose 审批后回填原幂等记录并发 Created / SkillProposed 事件
test("fix-4-6-8. propose 已有资产审批更新原记录；新建审批回填 asset_id 且事件准确", async () => {
  const base = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "knowledge",
      operation: "create",
      business_key: "doc:" + randomUUID(),
      payload: { title: "原题", body: "原文", tags: [] },
    }),
  );

  // 针对已有资产的 propose 不带 expected_revision → rejected
  const missingRev = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "knowledge",
      operation: "propose",
      asset_id: base.asset_id,
      expected_revision: null,
      payload: { body: "新文" },
    }),
  );
  assert.equal(missingRev.status, "rejected");

  // 带 expected_revision 的局部 propose → pending_review → approve 后更新同一 asset_id 到 rev 2
  const propUpd = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "knowledge",
      operation: "propose",
      asset_id: base.asset_id,
      expected_revision: 1,
      payload: { body: "候选新文" },
    }),
  );
  assert.equal(propUpd.status, "pending_review");
  const appUpd = await approve(propUpd.operation_id, "admin");
  assert.equal(appUpd.result?.status, "committed");
  assert.equal(appUpd.result?.asset_id, base.asset_id);
  assert.equal(appUpd.result?.revision, 2);

  // 新建 skill 的 propose：入队时发 SkillProposed，批准后发 SkillVersionCreated，且原幂等键重放能拿到真实 asset_id
  const idemKey = "idem-prop-" + randomUUID();
  const propSkill = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "skill",
      operation: "propose",
      idempotency_key: idemKey,
      payload: { name: "sql-debug", spec: "check explain plan" },
    }),
  );
  assert.equal(propSkill.status, "pending_review");
  const evPending = await pool.query(`SELECT event_type FROM outbox WHERE operation_id=$1`, [
    propSkill.operation_id,
  ]);
  assert.equal(evPending.rows[0]?.event_type, "SkillProposed");

  const appSkill = await approve(propSkill.operation_id, "admin");
  assert.equal(appSkill.result?.status, "committed");
  assert.ok(appSkill.result?.asset_id);

  // 客户端用原 idempotency_key 重放：应拿到回填后的 committed + 非空 asset_id + revision=1
  const replay = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "skill",
      operation: "propose",
      idempotency_key: idemKey,
      payload: { name: "sql-debug", spec: "check explain plan" },
    }),
  );
  assert.equal(replay.status, "committed");
  assert.equal(replay.asset_id, appSkill.result?.asset_id);
  assert.equal(replay.revision, 1);
});

// 5 & 9) 鉴权/限流拒绝不毒化 idempotency_key；撤销后不能靠幂等重放绕过；防 provenance.client_id 伪造
test("fix-5-9. 错 token 与限流不占用幂等键；撤销后重放被拒；provenance 伪造被拒", async () => {
  const cid = "idem-safe-" + randomUUID().slice(0, 8);
  const { token } = await registerClient({ client_id: cid, rate_limit_per_min: 1 });
  await pool.query(
    `INSERT INTO client_policies
       (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     VALUES ($1,'memory',true,true,'normal','{create,update}',false,true)`,
    [cid],
  );
  resetRateLimit(cid);

  // provenance.client_id 伪造 → rejected
  const spoof = await handleWrite(
    {
      ...mkReq({ client_id: cid, asset_type: "memory", operation: "create", payload: { content: "x", tags: [] } }),
      provenance: {
        provider: "other",
        client_id: "someone-else",
        origin_type: "user_executed",
        conversation_ref: null,
        evidence_refs: [],
        created_at: new Date().toISOString(),
      },
    },
    { token },
  );
  assert.equal(spoof.status, "rejected");

  const k1 = "key-tok-" + randomUUID();
  // 1) 错误 token 请求不毒化 k1
  const badTok = await handleWrite(
    mkReq({ client_id: cid, asset_type: "memory", operation: "create", idempotency_key: k1, payload: { content: "A" } }),
    { token: "bad-token" },
  );
  assert.equal(badTok.status, "rejected");

  // 2) 携带正确 token 使用同一 k1 → 成功 committed（耗尽本窗口 1 个令牌）
  const goodTok = await handleWrite(
    mkReq({ client_id: cid, asset_type: "memory", operation: "create", idempotency_key: k1, payload: { content: "A" } }),
    { token },
  );
  assert.equal(goodTok.status, "committed");

  // 3) 触发限流时不毒化 k2；重置窗口后同一 k2 重试成功
  const k2 = "key-rl-" + randomUUID();
  const rlHit = await handleWrite(
    mkReq({ client_id: cid, asset_type: "memory", operation: "create", idempotency_key: k2, payload: { content: "B" } }),
    { token },
  );
  assert.equal(rlHit.status, "rejected");
  assert.match(rlHit.message, /rate limit/);

  resetRateLimit(cid);
  const rlRetry = await handleWrite(
    mkReq({ client_id: cid, asset_type: "memory", operation: "create", idempotency_key: k2, payload: { content: "B" } }),
    { token },
  );
  assert.equal(rlRetry.status, "committed");

  // 4) 撤销 client 后，重放已成功的 k1 也必须被拒
  await revoke(cid);
  const afterRevoke = await handleWrite(
    mkReq({ client_id: cid, asset_type: "memory", operation: "create", idempotency_key: k1, payload: { content: "A" } }),
    { token },
  );
  assert.equal(afterRevoke.status, "rejected");
  assert.match(afterRevoke.message, /revoked/);
});

// 9b) 局部更新合并：knowledge_link 仅传 link 不丢 title/body；skill_test_submit → skill_publish 继承 test_passed=true
test("fix-9b. knowledge_link 局部更新保留原内容；skill_test_submit 通过后 skill_publish 空 payload 可发布", async () => {
  const kA = await handleWrite(
    mkReq({ client_id: ADMIN, asset_type: "knowledge", operation: "create", payload: { title: "标题A", body: "正文A" } }),
  );
  const kB = await handleWrite(
    mkReq({ client_id: ADMIN, asset_type: "knowledge", operation: "create", payload: { title: "标题B", body: "正文B" } }),
  );
  const linked = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "knowledge",
      operation: "update",
      asset_id: kA.asset_id,
      expected_revision: 1,
      payload: { link: { to_asset: kB.asset_id, relation: "depends_on" } },
    }),
  );
  assert.equal(linked.status, "committed");
  const kARow = await read.readAsset(ADMIN, kA.asset_id!);
  assert.ok(!("denied" in kARow));
  if (!("denied" in kARow)) {
    assert.equal((kARow.payload as { title: string }).title, "标题A");
    assert.equal((kARow.payload as { body: string }).body, "正文A");
  }

  // Skill：创建草稿 → test_submit(test_passed=true) → publish(只传 lifecycle='published' 不重传 test_passed/name/spec)
  const sk = await handleWrite(
    mkReq({ client_id: ADMIN, asset_type: "skill", operation: "create", payload: { name: "deploy", spec: "run compose" } }),
  );
  const tested = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "skill",
      operation: "update",
      asset_id: sk.asset_id,
      expected_revision: 1,
      payload: { lifecycle: "tested", test_passed: true, test_report: "40/40 pass" },
    }),
  );
  assert.equal(tested.status, "committed");

  const pub = await handleWrite(
    mkReq({
      client_id: ADMIN,
      asset_type: "skill",
      operation: "update",
      asset_id: sk.asset_id,
      expected_revision: 2,
      payload: { lifecycle: "published" },
    }),
  );
  // L3 技能发布进入 pending_review（不再因默认 test_passed=false 被误拒）
  assert.equal(pub.status, "pending_review");
  const pubApproved = await approve(pub.operation_id, "release-mgr");
  assert.equal(pubApproved.result?.status, "committed");
});

// 7 & 6b & 10) listAssets 权限下推防分页饥饿 + 非法 status 拦截 + review 查询按读权限隔离 + outbox pumpOnce
test("fix-7-10. listAssets 分页权限下推、非法 status 拒绝、待审查询权限隔离与 relay pumpOnce", async () => {
  const pTwin = randomUUID();
  // 先写 2 条 memory，后写 5 条更新的 knowledge
  await handleWrite({
    ...mkReq({ client_id: ADMIN, asset_type: "memory", operation: "create", payload: { content: "M1" } }),
    twin_id: pTwin,
  });
  await handleWrite({
    ...mkReq({ client_id: ADMIN, asset_type: "memory", operation: "create", payload: { content: "M2" } }),
    twin_id: pTwin,
  });
  for (let i = 0; i < 5; i++) {
    await handleWrite({
      ...mkReq({
        client_id: ADMIN,
        asset_type: "knowledge",
        operation: "create",
        payload: { title: `K${i}`, body: "b" },
      }),
      twin_id: pTwin,
    });
  }

  // MEM_READER 只可读 memory：limit=2 仍能准确拿到 2 条 memory（不被前 5 条 knowledge 挤空）
  const page = await read.listAssets(MEM_READER, { twin_id: pTwin, limit: 2 });
  assert.ok(Array.isArray(page));
  if (Array.isArray(page)) {
    assert.equal(page.length, 2);
    assert.ok(page.every((r) => r.asset_type === "memory"));
  }

  // 非法 status 字符串优雅返回 denied，不抛 Postgres 枚举异常
  const badStatus = await read.listAssets(MEM_READER, { twin_id: pTwin, status: "bogus_status" });
  assert.ok("denied" in badStatus);

  // 待审队列权限隔离：MEM_READER 看不到 knowledge 的待审记录，查详情返回 denied
  const pendingK = await handleWrite({
    ...mkReq({
      client_id: ADMIN,
      asset_type: "knowledge",
      operation: "propose",
      payload: { title: "机密知识", body: "不可越权读" },
    }),
    twin_id: pTwin,
  });
  const pendingM = await handleWrite({
    ...mkReq({
      client_id: ADMIN,
      asset_type: "memory",
      operation: "propose",
      payload: { content: "可读待审记忆" },
    }),
    twin_id: pTwin,
  });

  const visibleReviews = await listReviews({ twin_id: pTwin }, { clientId: MEM_READER });
  assert.ok(Array.isArray(visibleReviews));
  if (Array.isArray(visibleReviews)) {
    assert.equal(visibleReviews.length, 1);
    assert.equal(visibleReviews[0]?.operation_id, pendingM.operation_id);
  }
  const secretDetail = await getReview(pendingK.operation_id, { clientId: MEM_READER });
  assert.ok(secretDetail && "denied" in secretDetail);

  // Outbox relay pumpOnce 正常消费并标记 published
  const pumped = await pumpOnce(200);
  assert.ok(pumped >= 1);
});
