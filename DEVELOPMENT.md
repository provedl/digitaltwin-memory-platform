# 开发手册 — DigitalTwin Memory Platform

写给在新机器上接手本项目的人。目标：拉下代码后 10 分钟内能跑通测试，并清楚「现在到哪了、下一步做什么」。

---

## 1. 这是什么

一个 **MCP 双向读写服务**：把 MCP Server 从只读查询升级为 Read + Write 接口，让多个 AI 客户端（Claude / ChatGPT / Ollama …）共享同一套数字分身记忆（Memory / Knowledge / Experience / Skill 四类资产），支持创建、更新、归档、版本管理。

- 需求源：[规划.md](规划.md)
- 完整设计 + 实现状态：[IMPLEMENTATION-PLAN.md](IMPLEMENTATION-PLAN.md)（**先读这份**，顶部有「实现状态」表）
- 面向用户的简介：[README.md](README.md)

技术栈：**TypeScript + Node 24**；存储：**PostgreSQL（source of truth）+ Qdrant（语义索引，派生）**；传输：MCP **stdio**。

---

## 2. 环境要求

| 工具 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 22（开发用的是 24） | 跑 server / relay / 测试 |
| Docker | 任意近期版本 | 起 Postgres / Qdrant 容器 |
| Git | — | — |

无需本地装 Postgres / Qdrant —— 全部用 Docker 容器。

---

## 3. 从零跑起来（新机器）

```bash
git clone <本仓库地址>
cd <仓库目录>
npm install

# 复制环境变量模板（按需改端口/连接串）
cp env.sample.txt .env
```

### 3.1 起依赖容器

```bash
# PostgreSQL（主库）
docker run -d --name dt-pg \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=digitaltwin \
  -p 5432:5432 postgres:16-alpine

# Qdrant（向量库）
docker run -d --name dt-qdrant -p 6333:6333 qdrant/qdrant
```

> 测试时我用的是非标准端口（55432 / 56333）以免和本机现有服务冲突。见下方「跑测试」。

### 3.2 建表

```bash
npm run db:migrate    # 对 DATABASE_URL 指向的库执行 db/schema.sql（幂等，可重复跑）
```

### 3.3 跑测试（验证一切正常）

测试需要一个已迁移的 Postgres；语义检索那条用例需要 Qdrant（不可达会自动 skip）。

```bash
# 用测试端口起容器（推荐，和开发库隔离）
docker run -d --name dt-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=digitaltwin -p 55432:5432 postgres:16-alpine
docker run -d --name dt-qdrant -p 56333:6333 qdrant/qdrant

export DATABASE_URL="postgres://postgres:postgres@localhost:55432/digitaltwin"
export QDRANT_URL="http://localhost:56333"
npm run db:migrate
npm test
```

**预期：47 个测试全绿。** 跑完可以 `docker rm -f dt-pg dt-qdrant` 清理。

> Windows + Git Bash 注意：上面命令在 Git Bash 里直接可用。PowerShell 下 `export` 要换成 `$env:DATABASE_URL="..."`（或直接写进 `.env`，所有 `npm run` 脚本均已启用 `--env-file-if-exists=.env` 自动加载）。

### 3.4 跑 MCP server（可选，手动验证）

```bash
export DATABASE_URL="postgres://postgres:postgres@localhost:5432/digitaltwin"
export MCP_CLIENT_ID="claude"
export MCP_CLIENT_TOKEN="<该 client 的明文 token>"   # 见下方「注册 client」
npm run mcp
```

relay（事件投递 + reindex）另起一个进程：

```bash
npm run relay
```

---

## 4. 常用命令

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | TS 类型检查（无输出 = 通过） |
| `npm run build` | 编译到 dist/ |
| `npm run db:migrate` | 建表（自动读取 `.env`） |
| `npm run db:reindex` | 从 PostgreSQL 整库重建 Qdrant 向量索引（切换模型或 `EMBED_DIM` 后执行） |
| `npm run mcp` | 启动 MCP server (stdio) |
| `npm run relay` | 启动 Outbox relay（事件投递 + 自动补偿 reindex backlog） |
| `npm test` | 跑全部 47 个集成测试 |

---

## 5. 代码地图

```
db/schema.sql              PostgreSQL schema（唯一事实源：资产+版本+outbox+client+审计）
src/domain/
  contracts.ts             Zod 契约：WriteRequest/Result/Provenance + 四类 payload
  authorization.ts         L1/L2/L3 权限判级与敏感级比较
  events.ts                领域事件类型推导
src/db/
  pool.ts                  连接池 + 事务助手
  repository.ts            所有 SQL 集中在此（Application 层不写裸 SQL）
src/app/
  writeService.ts   ★核心   统一写入：身份/限流闸门→幂等→权限/敏感级→局部合并→乐观锁→状态机→落库→outbox
  readService.ts            读服务（读权限下推 SQL/Qdrant + 语义检索回主库）
  reviewService.ts          审批闭环 approve/reject（回填原操作终态）+ 权限隔离队列查询
  historyService.ts         版本历史 / diff / 带 Token 鉴权的回滚
  clientAuth.ts             统一身份闸门：撤销+token(SHA256)+限流令牌桶
  clientService.ts          client 注册 / token 轮换 / 撤销
  outboxRelay.ts            SKIP LOCKED 事件投递 + Qdrant reindex + backlog 自动补偿重试
  qdrantProjection.ts       向量投影（含维度校验 + 整库重建）+ 语义检索（embed() 当前为占位，见第 7 节）
src/mcp/
  server.ts                 MCP stdio server：注册 17 写 + 8 读/历史 Tool（含 asset_rollback）
  writeTools.ts             17 个写 Tool 精细化 Zod Schema（支持 upsert / propose 模式）
scripts/
  migrate.ts                数据库迁移脚本
  reindex.ts                Qdrant 派生向量索引整库重建脚本
test/                       47 个集成测试（见 IMPLEMENTATION-PLAN.md 第 8 节）
```

**不可违背的架构边界**：MCP Server 层不写 SQL、不直连 DB；所有读写经 Application Layer；PostgreSQL 是唯一事实源，Qdrant 可随时从主库重建。

---

## 6. 注册一个 client（手动试用前必做）

Token 校验是强制的：`clients.token_hash` 非空的 client 必须带正确 token 才能读写。注册拿 token：

```ts
// 临时脚本：node --import tsx/esm 一次性跑
import { registerClient } from "./src/app/clientService.js";
import { pool } from "./src/db/pool.js";

const { token } = await registerClient({ client_id: "claude", provider: "anthropic", rate_limit_per_min: 120 });
console.log("TOKEN（只显示这一次）:", token);

// 还要给它配读写权限（client_policies 表），示例：memory 可读写并自动提交
await pool.query(`
  INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
  VALUES ('claude','memory',true,true,'core','{create,update,upsert,supersede,archive,propose}',false,true)
  ON CONFLICT (client_id, asset_type) DO UPDATE SET can_read=true, can_write=true, auto_commit=true
`);
await pool.end();
```

把打印出的 token 设进 `MCP_CLIENT_TOKEN` 环境变量。权限模型细节见 IMPLEMENTATION-PLAN.md 第 4 节。

---

## 7. 当前进度 & 下一步（接手重点）

### 已完成（P0–P5，47 测试全绿）
规划 10 节的**内部逻辑全部实现并完成首轮 Code Review 加固**：双向读写、17 写 + 8 读/历史 Tool（含 `asset_rollback` 及 `upsert`/`propose` 模式）、L1/L2/L3 权限与敏感级防越权、乐观锁/版本/回滚/diff、审批闭环（含幂等状态回填与读权限隔离）、统一写入状态机、`SKIP LOCKED` outbox 事件 + Qdrant 自动重试与 `npm run db:reindex` 整库重建、Client 管理（注册/token/轮换/撤销/限流）。详见 IMPLEMENTATION-PLAN.md 实现状态表。

### 待做（P6 外部集成）—— 这是接手后的主线

**两处占位要换成真实外部系统，方案已和需求方确定：**

1. **真实 embedding → 本地 Ollama**
   - 位置：`src/app/qdrantProjection.ts` 的 `embed()`，当前是「字符编码取模」的确定性占位（语义检索能跑但不准）。
   - 方案：换成调 Ollama 的 embedding 模型（如 `nomic-embed-text`，注意 `embed()` 改为 `async`）。
   - 要点：Ollama 建议也放进 docker-compose 作为一个容器；`EMBED_DIM` 环境变量要改成模型实际维度（nomic-embed-text 是 768，当前默认 1536 要改）。
   - 向量库非 SoT，换算法和维度后直接执行已备好的 `npm run db:reindex` 即可重建 Qdrant collection 并重刷全量 active 资产，不影响主库数据。
   - **注意**：本机那个 `127.0.0.1:3000` 代理（Kiro API）只提供 chat 模型，**没有 embedding 端点**，不能用于此处。

2. **真实 Event Bus → Redis Stream**
   - 位置：`src/app/outboxRelay.ts` 的 `publishToBus()`，当前只打印日志。
   - 方案：换成 Redis Stream（`XADD` 投递，下游用消费组 `XREADGROUP` 消费）。需 `npm install redis`。
   - outbox 的至少一次投递 + 消费端按 `operation_id` 幂等已就绪，接上即用。

3. **docker-compose 一键部署**
   - 还没写。目标：一份 compose 把 Postgres + Qdrant + Redis + Ollama + MCP server + relay 一起拉起，启动时自动跑 migrate 和拉 embedding 模型。

> 上一次会话在「`npm install redis`」这一步被打断（当时在确认本机代理能否做 embedding —— 结论是不能）。接手就从「装 redis + 改 embed() 接 Ollama + 写 compose」继续。

### 可选加固（非阻塞，想做再做）
- 限流目前是**进程内**令牌桶；多实例部署需换成 Redis 共享限流。
- reindex backlog 是**内存 Set**，relay 重启会丢；要兜底需持久化或定时全量 reindex。
- 并发压力测试：乐观锁只用串行写验证过冲突，没在真并发下压测。
- HTTP transport 未做（当前只 stdio）。

---

## 8. 排错速查

| 现象 | 原因 / 处理 |
|---|---|
| 测试全在 `before`/`seedClient` 失败 | Postgres 没起或 `DATABASE_URL` 不对；确认容器 `pg_isready` |
| 写入返回 `rejected: invalid or missing token` | client 的 `token_hash` 非空但没带对 token；见第 6 节 |
| 写入返回 `rejected: rate limit exceeded` | 触发令牌桶限流；提高 `rate_limit_per_min` 或等窗口 |
| 写入返回 `conflict` | `expected_revision` 和库里当前版本不符；重新读取当前 revision 再试 |
| 语义检索用例被 skip | Qdrant 不可达（正常降级，非错误） |
| PowerShell 下 `export` 报错 | 换成 `$env:VAR="值"` |
```
