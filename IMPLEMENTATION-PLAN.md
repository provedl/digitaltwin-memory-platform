# DigitalTwin Memory Platform — 实施方案（MCP 双向读写）

> 本文档以 `规划.md` 为初始需求（而非对既有计划的补充），设计一份从零到可编码的完整蓝图。
> 技术栈：**TypeScript + Node**；存储：**关系库（PostgreSQL，source of truth）+ 独立向量库（Qdrant，语义索引，派生）**。
> 核心约束来自 `规划.md`：MCP Server 是标准双向接口，但**禁止直接操作数据库**，所有读写经 Application Layer；不另建记忆库。
>
> **已定技术决策**：L1 授权策略存运行时 policy 表（可热更新）；`propose` 与 L2/L3 未放行合并为同一条 `pending_review` 审批链；向量库用 **Qdrant**；MCP 传输用 **stdio（本地单机多 client）**。

---

## 实现状态（截至本轮）

本文档既是设计蓝图，也记录已落地实现。规划 10 节的**内部逻辑已全部实现并有集成测试覆盖**（47 个测试，真实 Postgres + Qdrant 容器下全绿）。

| 能力 | 状态 | 位置 |
|---|---|---|
| 统一写入（鉴权前置/幂等/乐观锁/状态机/局部合并/事件） | ✅ 已实现 | [writeService.ts](src/app/writeService.ts) |
| 17 个写 Tool（分领域严格 Schema + upsert/propose 模式） | ✅ | [writeTools.ts](src/mcp/writeTools.ts) |
| 8 个读与历史 Tool（含 `asset_rollback`） | ✅ | [server.ts](src/mcp/server.ts) |
| L1/L2/L3 权限判级与敏感级防越权 | ✅ | [authorization.ts](src/domain/authorization.ts) |
| 版本历史 / diff / 带 Token 回滚 | ✅ | [historyService.ts](src/app/historyService.ts) |
| 审批闭环（approve/reject/幂等回填/权限隔离查询） | ✅ | [reviewService.ts](src/app/reviewService.ts) |
| Client 管理（注册/token/轮换/撤销/限流） | ✅ | [clientAuth.ts](src/app/clientAuth.ts) · [clientService.ts](src/app/clientService.ts) |
| Outbox relay + Qdrant 投影与整库重建 | ✅ 逻辑完整 | [outboxRelay.ts](src/app/outboxRelay.ts) · [qdrantProjection.ts](src/app/qdrantProjection.ts) · [reindex.ts](scripts/reindex.ts) |
| 真实 embedding 模型 | ⏳ 占位 | `embed()` 为确定性占位，待接模型 |
| 真实 Event Bus | ⏳ 占位 | `publishToBus()` 为日志占位，待接消息总线 |

两处 ⏳ 是对接外部系统的集成工作，内部契约已就绪，替换占位即可。

---

## 0. 一句话架构

```
MCP Client (Claude / ChatGPT / Ollama …)
        │  MCP 协议 (stdio)
        ▼
┌─────────────────────────────────────────────┐
│ MCP Server 层                                 │
│  · 17 写 Tool + 7 读 Tool（Zod Schema 校验）   │
│  · 透传 client_id + 明文 Token                 │
│  · 把 Tool 调用翻译成 Application Command      │
│  （无业务逻辑、无 SQL、无直接 DB 连接）         │
└───────────────┬─────────────────────────────┘
                │  进程内调用
                ▼
┌─────────────────────────────────────────────┐
│ Application Layer（唯一的业务与数据入口）       │
│  · 统一身份闸门：撤销 + Token + 限流            │
│  · 权限分级 (L1/L2/L3) 判定                    │
│  · 乐观锁 / revision 冲突检测                   │
│  · 幂等 (idempotency_key)                      │
│  · 写入状态机 (accepted→committed/pending/…)   │
│  · 事务 + Outbox 发领域事件                    │
│  · 审批闭环 / 历史·diff·回滚 / 读服务          │
└───────┬───────────────────────┬──────────────┘
        ▼                       ▼
┌───────────────┐      ┌──────────────────────┐
│ PostgreSQL     │      │ Outbox → Event Bus    │
│ (SoT: 资产+版本)│      │  → Learning Engine     │
│                │      │  → Evolution Engine    │
└───────┬────────┘      └──────────────────────┘
        │ reindex（旁路派生，失败不阻塞 bus，可重建）
        ▼
┌───────────────┐
│ Qdrant (语义索引) │
└───────────────┘
```

**关键边界**：
- 强一致（revision、幂等、权限、事件）全部落在 PostgreSQL 一侧，在**单个数据库事务**内完成。
- 向量库是**派生只读副本**，由领域事件异步投影；丢失可整库从 PostgreSQL 重建。MCP 的写入**绝不**直接写向量库。

---

## 1. 资产模型（Memory / Knowledge / Experience / Skill）

四类资产共享同一套版本与审计基座，各自扩展领域字段。

### 1.1 公共基座（所有资产表共有列）

| 列 | 类型 | 说明 |
|---|---|---|
| `asset_id` | UUID | 主键，创建时由服务端生成 |
| `twin_id` | UUID | 所属数字分身 |
| `asset_type` | enum | memory / knowledge / experience / skill |
| `business_key` | text, nullable | 业务唯一标识，用于 `upsert`（`(twin_id, asset_type, business_key)` 唯一索引） |
| `revision` | int | 当前版本号，从 1 起 |
| `status` | enum | active / archived / superseded |
| `superseded_by` | UUID, nullable | supersede 时指向新资产 |
| `sensitivity` | enum | normal / core / sensitive（驱动 L2/L3 判定） |
| `payload` | jsonb | 领域内容（见下） |
| `provenance` | jsonb | 来源证据（第 5 节） |
| `created_at` / `updated_at` | timestamptz | — |

### 1.2 版本历史表（每类资产一张 `*_revisions`）

每次正式更新**不覆盖**原行，而是：主表行的 `revision+1`、`payload` 换新，同时把**旧快照**整行写入 `*_revisions`（含旧 revision、旧 payload、operation_id、changed_by）。
→ 满足规划第 6 节：版本历史查询、diff、回滚、保留旧版本。

### 1.3 领域 payload 要点

- **Memory**：事实/偏好片段；`sensitivity` 可为 core（用户核心画像）。
- **Knowledge**：结构化知识；支持 `knowledge_link`（图式关联，存 `knowledge_edges(from, to, relation)`）。
- **Experience**：经历；**必须区分"AI 提案"与"用户已执行"**（见第 5 节 provenance，这是规划第 108 行的硬要求）。`experience_reflect` / `experience_feedback` 产出反思与反馈，作为新 revision 或关联记录。
- **Skill**：技能；有发布生命周期（draft→tested→published），`skill_publish` 是 L3 操作且必须过测试（规划第 168 行）。

---

## 2. 统一写入请求 / 响应契约

### 2.1 请求（规划第 5 节，1:1 落地）

```typescript
// 所有写入 Tool 的入参基类，用 Zod 定义
const WriteRequest = z.object({
  twin_id:           z.string().uuid(),
  client_id:         z.string(),                 // 由 Server 从 Token 注入并与入参比对，不可伪造
  asset_type:        z.enum(["memory","knowledge","experience","skill"]),
  asset_id:          z.string().uuid().nullable(), // create 时为 null
  operation:         z.enum(["create","update","upsert","supersede","archive","propose"]),
  payload:           z.unknown(),                // 按 asset_type 二次校验为具体 schema
  expected_revision: z.number().int().nullable(), // update/supersede/archive 必填；create 为 null
  idempotency_key:   z.string().min(8),
  provenance:        Provenance,                 // 见 2.3
  requested_at:      z.string().datetime(),
});
```

### 2.2 响应（规划第 7 节）

```typescript
const WriteResult = z.object({
  status:       z.enum(["accepted","committed","pending_review","conflict","rejected","failed"]),
  asset_id:     z.string().uuid().nullable(),
  revision:     z.number().int().nullable(),
  operation_id: z.string().uuid(),              // 本次写入的唯一追踪 id
  message:      z.string(),
  next_action:  z.string().nullable(),          // 如 "awaiting L3 approval" / "resolve conflict with current revision N"
});
```

**诚实状态机（规划第 147 行 "accepted ≠ committed"）**：
- `accepted`：请求合法、已受理，但尚未落库（如异步/排队）。
- `committed`：已在事务内持久化、事件已入 outbox。**只有真正写成功才返回 committed。**
- `pending_review`：命中 `propose` 或 L2/L3 未自动放行，进审批队列。
- `conflict`：`expected_revision` 不匹配，返回当前 revision，**绝不静默覆盖**。
- `rejected`：权限/校验/业务规则拒绝。
- `failed`：系统异常。

### 2.3 Provenance（规划第 99 行 + 第 108 行）

```typescript
const Provenance = z.object({
  provider:        z.string(),       // "anthropic" / "openai" / "ollama" …
  client_id:       z.string(),
  origin_type:     z.enum([
                     "user_stated",     // 用户亲口说的
                     "user_executed",   // 用户已实际执行（可作经验）
                     "ai_proposed",     // ← AI 建议，默认不得当作已执行经验
                     "observed",        // 系统观测
                   ]),
  conversation_ref: z.string().nullable(),
  evidence_refs:    z.array(z.string()).default([]),
  created_at:       z.string().datetime(),
});
```

> **规则（硬约束）**：`origin_type === "ai_proposed"` 的 Experience 写入，Application Layer 一律置为 `pending_review` 或标记 `payload.unverified = true`，**不得**直接进入 active 的"用户经验"。这是全系统最重要的防污染闸门。

---

## 3. Tools 清单（规划第 2 节）

### 3.1 写 Tools（17 个）

| 资产 | Tools | 典型 operation / 级别 |
|---|---|---|
| Memory (4) | `memory_create` `memory_update` `memory_supersede` `memory_archive` | create=L1；core 记忆改/删=L3 |
| Knowledge (4) | `knowledge_create` `knowledge_update` `knowledge_link` `knowledge_archive` | create=L1；改已有=L2 |
| Experience (4) | `experience_create` `experience_update` `experience_reflect` `experience_feedback` | ai_proposed→pending；重要更新=L2 |
| Skill (5) | `skill_create` `skill_update` `skill_test_submit` `skill_feedback` `skill_publish` | publish=L3（且 `test_passed===true`） |

共 4+4+4+5 = **17 个**。每个 Tool = `WriteRequest` 基类 + 该 `asset_type` 的 payload Zod schema + 严格参数校验（规划第 65 行）。

两个特殊 Tool 的实现语义：
- **`knowledge_link`**：payload 带 `link{to_asset, relation}`，落库时校验目标存在且同 twin（否则 `rejected`，不是外键异常），写入 `knowledge_edges` 图表。
- **`skill_test_submit`** 置 `lifecycle='tested'`，**`skill_publish`** 置 `lifecycle='published'`；发布只认 `test_passed===true`，`lifecycle='tested'` 不能冒充通过（防绕过）。

### 3.2 读与历史 Tools（8 个）

| Tool | 作用 | 约束 |
|---|---|---|
| `asset_read` | 读单条资产 | 身份闸门 + 该类型 `can_read` |
| `asset_list` | 按 twin 列资产（默认 active） | 可读类型列表下推 SQL，保障分页准确 |
| `asset_search` | 语义检索 | 可读类型下推 Qdrant → **回主库读内容**（单一 SoT），核对 active |
| `asset_history` | 版本历史（规划第 6 节） | 身份闸门 + 资产类型 `can_read` |
| `asset_diff` | 版本差异（规划第 6 节） | 同上 |
| `asset_rollback` | 回滚到指定历史版本（规划第 6 节） | 身份闸门 + 走 `writeService` 正式升版写入 |
| `review_list` | 待审队列 | 身份闸门 + 按调用方 `can_read` 过滤可读资产类型 |
| `review_detail` | 待审详情（含请求快照） | 身份闸门 + 该资产类型 `can_read` |

读写共用统一身份闸门 `authenticateClient`（撤销 + token + 限流），保证安全边界对等。

---

## 4. 权限分级（规划第 4 节）

判级在 Application Layer，输入 = `(client 权限配置, asset_type, sensitivity, operation)`：

- **L1**：普通 Knowledge/Experience/非敏感 Memory 的 create/link → 若 client 策略允许自动提交 → 直接走事务 → `committed`。
- **L2**：改已有资产、事实冲突、重要经验更新 → 必过 revision 校验 + 冲突检测；按策略 `committed` 或 `pending_review`。
- **L3**：core 画像改/删、Skill 发布、敏感数据 → 必须 client 具备独立 L3 授权，否则 `rejected`；通常先 `pending_review`。

**不继承原则（规划第 80 行）**：读权限 ≠ 写权限。权限表按 `(client_id, asset_type, max_sensitivity, allowed_operations, auto_commit)` 独立配置；判级只认写权限位。

**L1 授权策略存运行时 policy 表（已定）**：`client_policies` 表按 `client_id` 存权限与 `auto_commit` 开关，Application Layer 判级时实时查询。改策略 = 改表行,立即生效，无需重签 Token 或重新注册 client，且每次变更落审计。这把"权限是什么"和"身份是谁（Token）"解耦：Token 只证明身份，权限永远以 policy 表当前值为准。

---

## 5. 版本与并发控制（规划第 6 节）

写入事务核心伪代码：

```
BEGIN;
  -- 幂等：先查 idempotency_key，命中则直接返回既有 operation 结果
  SELECT ... FROM write_operations WHERE idempotency_key = $k;  -- 命中→返回原结果

  -- 乐观锁：update/supersede/archive 校验版本
  SELECT revision FROM <asset> WHERE asset_id = $id FOR UPDATE;
  IF revision != expected_revision THEN
      RETURN conflict(current_revision);   -- 不覆盖
  END IF;

  -- 写旧快照 → 升版本 → 更新主表
  INSERT INTO <asset>_revisions (...旧行...);
  UPDATE <asset> SET payload=$p, revision=revision+1, updated_at=now();

  -- 记操作 + outbox 事件（同事务）
  INSERT INTO write_operations (operation_id, idempotency_key, status='committed', ...);
  INSERT INTO outbox (event_type, payload);
COMMIT;
```

- **幂等**（规划第 125 行）：`idempotency_key` 唯一索引 + 命中返回原 `operation_id`/结果。
- **回滚**（规划第 197 行）：从 `*_revisions` 取目标快照，作为一次**新的正式写入**（revision 继续递增，而非倒退），保留全链路审计。
- **diff**：任意两 revision 的 payload JSON 差异。

---

## 6. 事件与 Learning Engine 集成（规划第 8 节）

事件（MemoryCreated/Updated、Knowledge…、ExperienceCreated/Updated、SkillProposed/VersionCreated/Published、AssetConflictDetected）由 **Transactional Outbox** 保证：

- 事件与业务写入在**同一事务**内落 `outbox` 表 → 写成功则事件必不丢（解决规划里事件可靠性这一隐含要求）。
- 独立 relay 进程轮询 outbox → 投递 Event Bus → Learning Engine / Evolution Engine；至少一次投递，消费端按 `operation_id` 幂等。
- **bus 投递与向量库 reindex 解耦**（实现要点）：relay 对每条事件先投 bus（权威动作，成功即标 `published`，不重发），再旁路触发 Qdrant reindex。**reindex 失败只进内存 backlog，不阻塞事件流、不导致 bus 重发**。因此向量库永远可从主库重建，且 reindex 的失败不会拖累 Learning Engine 的事件消费。
- supersede 会为**旧资产**单独发一条下线事件，使 reindex 把被替代的旧事实从向量库移除，避免语义检索命中死资产。

Evolution Engine 可据回写经验发现技能缺口、生成 Skill 候选（= `SkillProposed` / draft），但 `skill_publish` 仍受 L3 + `test_passed===true` 闸门约束。

---

## 7. MCP Client 管理（规划第 9 节）

管理面：Client 注册、独立身份、读/写权限配置、资产类型权限、敏感级权限、单独撤销、Token 轮换、操作审计、频率限制。实现见 [clientAuth.ts](src/app/clientAuth.ts) / [clientService.ts](src/app/clientService.ts)。

- **身份 / Token**：`registerClient` 生成 32 字节随机 Token，返回明文一次，库里只存 **SHA-256 哈希**（`clients.token_hash`）。校验时对请求携带的明文 Token 重新哈希，用 `timingSafeEqual` **抗时序攻击**比对。Token 不进 `WriteRequest`、不入审计/操作快照（避免凭证泄露），作为 `handleWrite(req, { token })` 的独立参数透传。
- **统一身份闸门**（`authenticateClient`）：撤销检查 → token 校验（`token_hash` 非空则必验）→ 限流。**读写路径调用同一函数**，安全边界对等。
- **轮换**（规划第 9 节）：`rotateToken` 只换 `token_hash`，旧 Token 立即失效、新 Token 生效，并重置该 client 的限流桶。
- **撤销**（规划第 199 行）：`revoke` 置 `revoked=true`，之后任何 Token 写入/读取 → `rejected`。
- **限流**：按 `client_id` 的令牌桶（`rate_limit_per_min` → 每秒补充 + 突发容量 = 每分钟额度），超额 → `rejected`。
- **审计**：每次写入落 `audit_log(operation_id, client_id, twin_id, asset_id, operation, status, at)`。

> **内部可信执行例外**：审批 approve 走 `trustedInternal`，跳过 token/限流（身份已在审批入口验过），但仍要求 client 存在且未撤销。

---

## 7b. 审批闭环（approve / reject / 查询）

`pending_review` 入队后的放行/拒绝执行，实现见 [reviewService.ts](src/app/reviewService.ts)：

- **approve**：从 `write_operations.request` 取出挂起时的原始请求快照，以 `reviewApproved + trustedInternal` 旁路**重新执行正式写入**——跳过再次入队，但幂等、**乐观锁、状态机、事件、落库**全程照走。用派生幂等键 `review:{operation_id}` 执行，使重复 approve 幂等。执行后标记审批已决、把原挂起操作推进到执行结果的终态。
- **审批期乐观锁**：挂起请求带着当初的 `expected_revision`，若审批期间资产被改动，approve 执行返回 `conflict`、**不盲目覆盖**——人工批准的是"基于某版本的改动"，版本变了需重新评估。
- **reject**：仅标记关闭，不落库，原操作推进为 `rejected`。
- **查询**：`listReviews`（按 twin/类型/级别过滤，默认未决）、`getReview`（单条详情含请求快照与证据）。审批人用一套 API 完成"看 → 批/拒"。

---

## 7c. 版本历史 / diff / 回滚（规划第 6 节）

实现见 [historyService.ts](src/app/historyService.ts)：

- **getHistory**：`asset_revisions`（历史快照）UNION 主表（当前行）列出完整版本序列，当前行标 `is_current`，历史行带真实 `operation_id`。
- **diff**：任意两 revision 的 payload 字段级差异（added/removed/changed）。
- **rollback**：取目标 revision 的 payload，以当前 revision 作 `expected_revision` 发一次**正式 update**——走 writeService 完整路径。因此回滚是"以旧内容做一次新的正式更新"，**revision 继续递增（不倒退）**，历史完整保留，且受乐观锁与权限判级约束（core 资产的回滚也会进 `pending_review`）。
- 历史/diff 受身份闸门 + 资产类型 `can_read` 约束。

---

## 8. 验收测试映射（规划第 10 节，逐条落为用例）

| # | 规划场景 | 验证点 |
|---|---|---|
| 1 | Claude 建 Experience | create→committed，provenance.origin_type 正确 |
| 2 | ChatGPT 读该 Experience | 跨 client 可读（读权限） |
| 3 | Ollama 读同一 Experience | 同上，证明单一 SoT |
| 4 | Claude 更新 Knowledge | update + 正确 expected_revision→committed，生成新 revision |
| 5 | 两 client 同时改同一 Memory | 并发 |
| 6 | 第二个收到版本冲突 | 落后方得 `conflict` + current_revision，无覆盖 |
| 7 | 未授权 client 写入 | `rejected`（无写权限） |
| 8 | 普通写 client 发布 Skill | `rejected`（无 L3） |
| 9 | 重复 idempotency_key | 返回首次 `operation_id`，不重复落库 |
| 10 | 正式写后回滚 | 回滚产生新 revision，旧内容恢复 |
| 11 | 写成功后其他 client 检索到新资产 | 关系库即刻可查；向量库在 reindex 后可语义查 |
| 12 | 撤销 client 后继续写 | `rejected`（Token 失效） |

规划 12 条全部落为用例并通过。实际测试集已扩展到 **47 个**（6 个测试文件），额外覆盖：supersede 建新资产与 business_key 不冲突、upsert 在归档/替代后的恢复、状态守卫、敏感级防越权与防静默降级、skill 发布防绕过与局部更新继承、knowledge_link 归属校验与局部更新、审批 approve/reject/幂等/审批期冲突/原幂等记录回填/队列权限隔离、版本历史/diff/带 Token 回滚、读路径分页权限下推、token 轮换、限流防幂等键污染。

- [test/acceptance.test.ts](test/acceptance.test.ts) — 规划 12 场景 + 写入边界（20）
- [test/review.test.ts](test/review.test.ts) — 审批闭环与查询（5）
- [test/history.test.ts](test/history.test.ts) — 历史/diff/回滚（6）
- [test/read.test.ts](test/read.test.ts) — 读权限与语义检索（4）
- [test/clientauth.test.ts](test/clientauth.test.ts) — token/轮换/撤销/限流/读路径对等（5）
- [test/review_fixes.test.ts](test/review_fixes.test.ts) — Code Review 10 项修复专项回归（7）

---

## 9. 落地分期（实际进度）

1. **P0 数据与契约** — ✅ PostgreSQL schema（四资产 + revisions + write_operations + pending_reviews + outbox + clients + client_policies + audit）、Zod 契约、写入事务骨架（乐观锁+幂等+状态机）。
2. **P1 MCP Tools** — ✅ 17 个写 Tool + 7 个读 Tool 接 Application Command；Client 身份/Token 校验。
3. **P2 事件与投影** — ✅ Outbox relay、领域事件、Qdrant reindex 消费者（bus 投递与 reindex 解耦）。
4. **P3 权限与管理面** — ✅ L1/L2/L3 判级、Client 管理（注册/轮换/撤销）、审计、限流。
5. **P4 审批与历史** — ✅ pending_review approve/reject 执行闭环 + 队列查询；版本历史/diff/回滚。
6. **P5 验收** — ✅ 40 个集成测试全绿（真实 Postgres + Qdrant）。
7. **P6 外部集成** — ⏳ 真实 embedding 模型 + Event Bus（占位待替换，内部契约已就绪）。

---

## 10. 已定技术决策（原开放项已闭环）

1. **L1 授权策略** → 运行时 `client_policies` 表，可热更新、带审计（见第 4 节）。
2. **propose 与 pending_review** → 合并为同一条审批链：`propose` 操作、L2/L3 未自动放行、`ai_proposed` 经验，统一落 `pending_review` 状态进同一审批队列（见第 2.2、2.3 节）。
3. **向量库** → **Qdrant**（TypeScript SDK 成熟、部署轻）。reindex 消费者从 outbox 事件取资产 → 算 embedding → upsert 到 Qdrant collection（按 `twin_id` 分 collection 或用 payload filter）。
4. **MCP 传输** → **stdio**，本地单机多 client。身份方案：client 启动时经环境变量携带 `client_id` + 明文 Token，Application 层按 `token_hash`（SHA-256）比对校验；撤销即失效。（未来要远程多租户再加 HTTP transport，Application Layer 不变。）

## 11. 下一步

P0–P5 已完成（见第 9 节）。唯一剩余项是 **P6 外部集成**：

1. **真实 embedding**：把 `qdrantProjection.ts` 的确定性占位 `embed()` 换成 embedding 模型调用。向量库非 SoT，换算法后整库 reindex 即可，不影响主库。
2. **真实 Event Bus**：把 `outboxRelay.ts` 的 `publishToBus()` 日志占位换成消息总线（Kafka/NATS 等）publish。outbox 的至少一次投递 + 消费端按 `operation_id` 幂等已就绪。

两项都是替换占位、对接外部系统，不改内部契约与数据流。
