// Outbox relay — 第 6 节。轮询 outbox 未发布事件 → 投递 Event Bus（Learning/Evolution Engine）。
// 两条动作分离：
//   · bus 投递是事件的权威动作（FOR UPDATE SKIP LOCKED 防并发多实例重复投递），成功即标 published。
//   · Qdrant reindex 是旁路派生动作（在 DB 事务提交后执行，不持锁）：失败不阻塞事件流、不导致 bus 重发，
//     记入 reindexBacklog 由主循环自动补偿重试，或通过 db:reindex 整库重建。
import { pathToFileURL } from "node:url";
import { pool } from "../db/pool.js";
import { reindexAsset } from "./qdrantProjection.js";

// reindex 失败的资产集合（按 twin_id|asset_id），由主循环自动重试消费。
export const reindexBacklog = new Set<string>();

interface OutboxRow {
  event_id: string;
  event_type: string;
  twin_id: string;
  asset_id: string | null;
  operation_id: string | null;
  payload: unknown;
}

// 投递单条事件给下游。真实环境替换为消息总线 publish。
async function publishToBus(row: OutboxRow): Promise<void> {
  // Learning Engine / Evolution Engine 的订阅入口（此处用日志占位）
  process.stderr.write(`[relay] → bus ${row.event_type} asset=${row.asset_id}\n`);
}

// 旁路 reindex：失败只记 backlog，绝不抛出到主流程。
async function tryReindex(row: OutboxRow): Promise<void> {
  if (!row.asset_id || row.event_type.startsWith("AssetConflict") || row.event_type === "SkillProposed") {
    return;
  }
  try {
    await reindexAsset(row.twin_id, row.asset_id);
    reindexBacklog.delete(`${row.twin_id}|${row.asset_id}`);
  } catch (e) {
    reindexBacklog.add(`${row.twin_id}|${row.asset_id}`);
    process.stderr.write(
      `[relay] reindex deferred asset=${row.asset_id}: ${(e as Error).message} (backlog=${reindexBacklog.size})\n`,
    );
  }
}

// 补偿消费 reindexBacklog 中暂存的资产（Qdrant 恢复后自动追平）
export async function flushReindexBacklog(limit = 50): Promise<number> {
  if (reindexBacklog.size === 0) return 0;
  let recovered = 0;
  const entries = Array.from(reindexBacklog).slice(0, limit);
  for (const key of entries) {
    const sep = key.indexOf("|");
    if (sep <= 0) {
      reindexBacklog.delete(key);
      continue;
    }
    const twinId = key.slice(0, sep);
    const assetId = key.slice(sep + 1);
    try {
      await reindexAsset(twinId, assetId);
      reindexBacklog.delete(key);
      recovered++;
    } catch {
      // Qdrant 仍不可用，保留在 backlog 等待下一轮
      break;
    }
  }
  return recovered;
}

export async function pumpOnce(batch = 50): Promise<number> {
  const client = await pool.connect();
  const publishedRows: OutboxRow[] = [];
  let publishErr: unknown = null;

  try {
    await client.query("BEGIN");
    const { rows } = await client.query<OutboxRow>(
      `SELECT event_id, event_type, twin_id, asset_id, operation_id, payload
         FROM outbox
        WHERE NOT published
        ORDER BY created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batch],
    );

    for (const row of rows) {
      try {
        // 1) 权威动作：投 bus
        await publishToBus(row);
        // 2) 标记 published —— 事件已交付下游，不再重发
        await client.query(
          `UPDATE outbox SET published=true, published_at=now() WHERE event_id=$1`,
          [row.event_id],
        );
        publishedRows.push(row);
      } catch (e) {
        publishErr = e;
        break;
      }
    }

    // 提交已成功投递的条目，未成功的留在未发布状态待下轮重试
    await client.query("COMMIT");
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback error */
    }
    throw e;
  } finally {
    client.release();
  }

  // 3) 旁路动作（已释放 DB 连接与行锁）：触发 Qdrant reindex
  for (const row of publishedRows) {
    await tryReindex(row);
  }

  if (publishErr) throw publishErr;
  return publishedRows.length;
}

// 独立进程入口：持续轮询 + 自动补偿 backlog
async function main() {
  process.stderr.write("[relay] outbox relay started\n");
  for (;;) {
    try {
      const n = await pumpOnce();
      if (reindexBacklog.size > 0) {
        await flushReindexBacklog();
      }
      if (n === 0) await new Promise((r) => setTimeout(r, 1000));
    } catch (e) {
      process.stderr.write(`[relay] pump error: ${(e as Error).message}\n`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

// Windows 下 process.argv[1] 是带反斜杠的本地路径，需经 pathToFileURL 规范化后再比较
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
