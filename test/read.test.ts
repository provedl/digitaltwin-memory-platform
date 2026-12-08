// Read 服务测试 — 读权限约束 + 语义检索回主库。
// 语义检索部分需要 QDRANT_URL 可达；无 Qdrant 时该用例会跳过。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { handleWrite } from "../src/app/writeService.js";
import * as read from "../src/app/readService.js";
import type { WriteRequest } from "../src/domain/contracts.js";

const TWIN = randomUUID();
const RW = "rw-client";       // 对所有类型可读可写
const MEM_ONLY = "mem-only";  // 只对 memory 可读

async function seed() {
  for (const id of [RW, MEM_ONLY]) {
    await pool.query(
      `INSERT INTO clients (client_id, token_hash, revoked) VALUES ($1,'',false)
       ON CONFLICT (client_id) DO NOTHING`, [id]);
  }
  for (const at of ["memory", "knowledge", "experience", "skill"] as const) {
    await pool.query(
      `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,true,true,'core','{create,update,upsert,supersede,archive,propose}',false,true)
       ON CONFLICT (client_id, asset_type) DO UPDATE SET can_read=true, auto_commit=true`, [RW, at]);
  }
  // mem-only：只有 memory 可读，其余 can_read=false
  await pool.query(
    `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     VALUES ($1,'memory',true,false,'normal','{}',false,false)
     ON CONFLICT (client_id, asset_type) DO UPDATE SET can_read=true`, [MEM_ONLY]);
  for (const at of ["knowledge", "experience", "skill"] as const) {
    await pool.query(
      `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
       VALUES ($1,$2,false,false,'normal','{}',false,false)
       ON CONFLICT (client_id, asset_type) DO UPDATE SET can_read=false`, [MEM_ONLY, at]);
  }
}

function w(over: Partial<WriteRequest> & Pick<WriteRequest, "asset_type" | "operation">): WriteRequest {
  return {
    twin_id: TWIN, client_id: RW, asset_id: null, expected_revision: null,
    payload: {}, idempotency_key: randomUUID(), business_key: null, sensitivity: "normal",
    provenance: { provider: RW, client_id: RW, origin_type: "user_executed",
                  conversation_ref: null, evidence_refs: [], created_at: new Date().toISOString() },
    requested_at: new Date().toISOString(), ...over,
  } as WriteRequest;
}

before(seed);
after(async () => { await pool.end(); });

// 读单条：有权限返回，无权限 denied
test("asset_read. 权限控制", async () => {
  const m = await handleWrite(w({ asset_type: "memory", operation: "create", payload: { content: "可读M", tags: [] } }));
  const k = await handleWrite(w({ asset_type: "knowledge", operation: "create", payload: { title: "密K", body: "b", tags: [] } }));

  const okMem = await read.readAsset(MEM_ONLY, m.asset_id!);
  assert.ok(!("denied" in okMem));

  const denyKnow = await read.readAsset(MEM_ONLY, k.asset_id!);
  assert.ok("denied" in denyKnow); // mem-only 不能读 knowledge
});

// 列表未指定类型：只返回有读权限的类型
test("asset_list. 未指定类型时按读权限过滤", async () => {
  const listTwin = randomUUID();
  await handleWrite({ ...w({ asset_type: "memory", operation: "create", payload: { content: "L-M", tags: [] } }), twin_id: listTwin });
  await handleWrite({ ...w({ asset_type: "knowledge", operation: "create", payload: { title: "L-K", body: "b", tags: [] } }), twin_id: listTwin });

  const asRW = await read.listAssets(RW, { twin_id: listTwin });
  assert.ok(Array.isArray(asRW));
  if (Array.isArray(asRW)) assert.equal(asRW.length, 2); // 两类都能读

  const asMem = await read.listAssets(MEM_ONLY, { twin_id: listTwin });
  assert.ok(Array.isArray(asMem));
  if (Array.isArray(asMem)) {
    assert.equal(asMem.length, 1); // 只看得到 memory
    assert.equal(asMem[0]?.asset_type, "memory");
  }
});

// 指定无权限类型 → denied
test("asset_list. 指定无权限类型 → denied", async () => {
  const r = await read.listAssets(MEM_ONLY, { twin_id: TWIN, asset_type: "knowledge" });
  assert.ok("denied" in r);
});

// 语义检索（需 Qdrant）：写入 → relay reindex → 检索命中并回主库读内容
test("asset_search. 语义检索回主库", async (t) => {
  const qdrantUp = await fetch((process.env.QDRANT_URL ?? "http://localhost:6333") + "/readyz")
    .then((r) => r.ok).catch(() => false);
  if (!qdrantUp) { t.skip("Qdrant 不可达，跳过语义检索"); return; }

  const { reindexAsset } = await import("../src/app/qdrantProjection.js");
  const sTwin = randomUUID();
  const a = await handleWrite({ ...w({ asset_type: "memory", operation: "create", payload: { content: "向量检索测试内容", tags: [] } }), twin_id: sTwin });
  await reindexAsset(sTwin, a.asset_id!); // 直接触发投影（跳过 relay 异步）

  const hits = await read.search(RW, sTwin, "向量检索测试内容", { limit: 5 });
  assert.ok(Array.isArray(hits));
  if (Array.isArray(hits)) {
    assert.ok(hits.some((h) => h.asset_id === a.asset_id)); // 命中
    const hit = hits.find((h) => h.asset_id === a.asset_id);
    assert.equal((hit?.payload as { content?: string }).content, "向量检索测试内容"); // 内容来自主库
  }
});
