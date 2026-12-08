// Outbox relay — 第 6 节。轮询 outbox 未发布事件 → 投递 Event Bus（Learning/Evolution Engine）。
// 两条动作分离：
//   · bus 投递是事件的权威动作，成功即标 published（至少一次投递，消费端按 operation_id 幂等）。
//   · Qdrant reindex 是旁路派生动作：失败不阻塞事件流、不导致 bus 重发，只记入 backlog 供兜底重建。
// 这样既不队头阻塞，也不会因 reindex 失败而重复 publishToBus。
import { pathToFileURL } from "node:url";
import { pool } from "../db/pool.js";
import { reindexAsset } from "./qdrantProjection.js";

// reindex 失败的资产集合（按 twin_id|asset_id）。可由定时任务或整库重建消费。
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
  if (!row.asset_id || row.event_type.startsWith("AssetConflict")) return;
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

export async function pumpOnce(batch = 50): Promise<number> {
  const { rows } = await pool.query<OutboxRow>(
    `SELECT event_id, event_type, twin_id, asset_id, operation_id, payload
       FROM outbox WHERE NOT published
       ORDER BY created_at ASC LIMIT $1`,
    [batch],
  );
  for (const row of rows) {
    // 1) 权威动作：投 bus。失败则抛出，本条 published 不置真，下轮整体重试本批（幂等消费）。
    await publishToBus(row);
    // 2) 标记 published —— 事件已交付下游，不再重发。
    await pool.query(
      `UPDATE outbox SET published=true, published_at=now() WHERE event_id=$1`,
      [row.event_id],
    );
    // 3) 旁路动作：reindex。失败不影响已发布状态，仅进 backlog。
    await tryReindex(row);
  }
  return rows.length;
}

// 独立进程入口：持续轮询
async function main() {
  process.stderr.write("[relay] outbox relay started\n");
  for (;;) {
    try {
      const n = await pumpOnce();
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
