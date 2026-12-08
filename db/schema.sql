-- DigitalTwin Memory Platform — PostgreSQL schema (source of truth)
-- 对应 IMPLEMENTATION-PLAN.md 第 1/5/6/7 节。所有强一致状态都在此库，Qdrant 为派生索引。

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid()

-- ─────────────────────────────────────────────────────────────
-- 枚举
-- ─────────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE asset_type AS ENUM ('memory','knowledge','experience','skill');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE asset_status AS ENUM ('active','archived','superseded');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE sensitivity AS ENUM ('normal','core','sensitive');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE write_operation AS ENUM ('create','update','upsert','supersede','archive','propose');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE write_status AS ENUM
    ('accepted','committed','pending_review','conflict','rejected','failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE origin_type AS ENUM ('user_stated','user_executed','ai_proposed','observed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ─────────────────────────────────────────────────────────────
-- 资产主表（四类共用一张表 + asset_type 区分；payload 存领域内容）
--   公共基座见 IMPLEMENTATION-PLAN.md 1.1
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assets (
  asset_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  twin_id        UUID NOT NULL,
  asset_type     asset_type NOT NULL,
  business_key   TEXT,                           -- upsert 用业务唯一键
  revision       INT  NOT NULL DEFAULT 1,
  status         asset_status NOT NULL DEFAULT 'active',
  superseded_by  UUID REFERENCES assets(asset_id),
  sensitivity    sensitivity NOT NULL DEFAULT 'normal',
  payload        JSONB NOT NULL,
  provenance     JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- upsert 的业务唯一约束：同一 twin + 类型下 business_key 唯一。
-- 仅约束 active 资产：这样 supersede/archive 后旧资产腾出 business_key，新事实可继承同一业务身份。
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_business_key
  ON assets (twin_id, asset_type, business_key)
  WHERE business_key IS NOT NULL AND status = 'active';

CREATE INDEX IF NOT EXISTS ix_assets_twin_type ON assets (twin_id, asset_type, status);

-- knowledge_link 的图式关联
CREATE TABLE IF NOT EXISTS knowledge_edges (
  from_asset  UUID NOT NULL REFERENCES assets(asset_id),
  to_asset    UUID NOT NULL REFERENCES assets(asset_id),
  relation    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (from_asset, to_asset, relation)
);

-- ─────────────────────────────────────────────────────────────
-- 版本历史：每次正式更新把【旧快照】整行写入这里（第 5 节）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS asset_revisions (
  asset_id      UUID NOT NULL REFERENCES assets(asset_id),
  revision      INT  NOT NULL,                   -- 被归档的那个旧 revision 号
  status        asset_status NOT NULL,
  sensitivity   sensitivity NOT NULL,
  payload       JSONB NOT NULL,
  provenance    JSONB NOT NULL,
  operation_id  UUID NOT NULL,                   -- 产生这次变更的操作
  changed_by    TEXT NOT NULL,                   -- client_id
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, revision)
);

-- ─────────────────────────────────────────────────────────────
-- 幂等 + 操作追踪（第 5 节幂等、第 7 节状态）
--   idempotency_key 唯一；命中直接返回原结果
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS write_operations (
  operation_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key  TEXT NOT NULL,
  client_id        TEXT NOT NULL,
  twin_id          UUID NOT NULL,
  asset_type       asset_type NOT NULL,
  asset_id         UUID,
  operation        write_operation NOT NULL,
  status           write_status NOT NULL,
  result_revision  INT,
  message          TEXT NOT NULL DEFAULT '',
  next_action      TEXT,
  request          JSONB NOT NULL,               -- 原始请求快照
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_write_idem
  ON write_operations (client_id, idempotency_key);

-- ─────────────────────────────────────────────────────────────
-- 待审批队列（propose / L2L3 未放行 / ai_proposed 经验 统一进这里，第 10 节决策2）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS pending_reviews (
  operation_id  UUID PRIMARY KEY REFERENCES write_operations(operation_id),
  twin_id       UUID NOT NULL,
  asset_type    asset_type NOT NULL,
  asset_id      UUID,
  operation     write_operation NOT NULL,
  level         TEXT NOT NULL,                   -- L1/L2/L3
  reason        TEXT NOT NULL,                   -- propose / sensitivity / ai_proposed / conflict-policy
  payload       JSONB NOT NULL,
  provenance    JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ,
  resolution    TEXT                             -- approved / rejected
);

-- ─────────────────────────────────────────────────────────────
-- Transactional Outbox：事件与业务写入同事务落此表（第 6 节）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS outbox (
  event_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type   TEXT NOT NULL,                    -- MemoryCreated / AssetConflictDetected / ...
  twin_id      UUID NOT NULL,
  asset_id     UUID,
  operation_id UUID,
  payload      JSONB NOT NULL,
  published    BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ix_outbox_unpublished ON outbox (created_at) WHERE NOT published;

-- ─────────────────────────────────────────────────────────────
-- Client 管理 + 运行时权限策略（第 4/7 节，第 10 节决策1）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS clients (
  client_id    TEXT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT '',
  provider     TEXT NOT NULL DEFAULT '',
  token_hash   TEXT NOT NULL,                    -- 签名 Token 的哈希；撤销=清空/改此值
  revoked      BOOLEAN NOT NULL DEFAULT false,
  rate_limit_per_min INT NOT NULL DEFAULT 120,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 运行时权限策略：按 (client, 资产类型) 配读写、可写敏感上限、允许操作、是否自动提交
CREATE TABLE IF NOT EXISTS client_policies (
  client_id        TEXT NOT NULL REFERENCES clients(client_id) ON DELETE CASCADE,
  asset_type       asset_type NOT NULL,
  can_read         BOOLEAN NOT NULL DEFAULT false,
  can_write        BOOLEAN NOT NULL DEFAULT false,
  max_sensitivity  sensitivity NOT NULL DEFAULT 'normal',  -- 可写的最高敏感级
  allowed_ops      write_operation[] NOT NULL DEFAULT '{}',
  can_publish_skill BOOLEAN NOT NULL DEFAULT false,         -- L3：skill_publish
  auto_commit      BOOLEAN NOT NULL DEFAULT false,          -- L1 自动提交开关
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, asset_type)
);

-- ─────────────────────────────────────────────────────────────
-- 审计日志（第 7 节）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_log (
  id           BIGSERIAL PRIMARY KEY,
  operation_id UUID,
  client_id    TEXT NOT NULL,
  twin_id      UUID,
  asset_id     UUID,
  asset_type   asset_type,
  operation    write_operation,
  status       write_status,
  detail       TEXT NOT NULL DEFAULT '',
  at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_audit_client ON audit_log (client_id, at DESC);

COMMIT;
