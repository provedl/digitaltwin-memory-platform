# DigitalTwin Memory Platform

MCP 双向读写服务。把 MCP Server 从只读查询升级为 **Read + Write** 的标准双向访问接口，支持 Memory / Knowledge / Experience / Skill 四类资产的创建、更新、归档与版本管理。

设计蓝图见 [IMPLEMENTATION-PLAN.md](IMPLEMENTATION-PLAN.md)；原始需求见 [规划.md](规划.md)。

## 架构要点

- **MCP Server**（[src/mcp/](src/mcp/)）：注册写 Tools、校验 client 身份，把 Tool 调用翻译成统一 `WriteRequest`。不碰 SQL。
- **Application Layer**（[src/app/writeService.ts](src/app/writeService.ts)）：唯一业务与数据入口。一次写入 = 一个 DB 事务：幂等 → 权限判级 → 乐观锁/冲突 → 落库 → 操作记录 → outbox 事件。
- **PostgreSQL**（[db/schema.sql](db/schema.sql)）：source of truth。资产 + 版本历史 + 幂等操作 + 待审队列 + outbox + client 策略 + 审计。
- **Qdrant**（[src/app/qdrantProjection.ts](src/app/qdrantProjection.ts)）：派生语义索引，由 outbox 事件异步 reindex，可整库从主库重建。

## 关键不变量

- `accepted` ≠ `committed`：只有真正落库才返回 `committed`。
- `ai_proposed` 的 Experience 一律进 `pending_review`，不得当作用户已执行经验。
- 读权限 ≠ 写权限；权限按 `(client_id, asset_type)` 在运行时 `client_policies` 表独立配置，可热更新。
- 乐观锁：`expected_revision` 不匹配返回 `conflict`，绝不静默覆盖。
- 事件与业务写入同事务落 outbox，保证不丢。

## 本地运行

```bash
npm install
cp env.sample.txt .env          # 按需修改连接串

# 起依赖（示例）
docker run -d --name dt-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=digitaltwin -p 5432:5432 postgres:16-alpine
docker run -d --name dt-qdrant -p 6333:6333 qdrant/qdrant

npm run db:migrate              # 建表
npm run mcp                     # 启动 MCP Server (stdio)
npm run relay                   # 另起 relay 投递事件 + reindex
npm run db:reindex              # 切换 embedding 模型/维度后从主库整库重建向量索引
```

## 测试

```bash
# 需要一个已迁移的 Postgres（Qdrant 可选，语义检索用例需要）
DATABASE_URL=postgres://postgres:postgres@localhost:5432/digitaltwin npm test
```

[test/](test/) 包含 6 个测试文件共 **47 个集成测试**，覆盖规划第 10 节全部 12 条验收场景及权限边界、幂等、局部更新、审批闭环、版本回滚与异常回归。

## Tools 清单（17 写 + 8 读/历史）

| 分类 | Tools |
|---|---|
| Memory (写) | `memory_create` `memory_update` `memory_supersede` `memory_archive` |
| Knowledge (写) | `knowledge_create` `knowledge_update` `knowledge_link` `knowledge_archive` |
| Experience (写) | `experience_create` `experience_update` `experience_reflect` `experience_feedback` |
| Skill (写) | `skill_create` `skill_update` `skill_test_submit` `skill_feedback` `skill_publish` |
| 读 / 历史 / 待审 | `asset_read` `asset_list` `asset_search` `asset_history` `asset_diff` `asset_rollback` `review_list` `review_detail` |
