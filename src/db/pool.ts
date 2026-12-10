// PostgreSQL 连接池 + 事务助手。
import pg from "pg";

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/digitaltwin",
  max: Number(process.env.PG_POOL_MAX ?? 10),
  // 默认 0 = 无限等待：DB 不可达时请求会一直挂起（前端表现为永远"连接中"）
  connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 5000),
});

// 空闲连接被服务端断开（PG 重启 / 网络抖动）时 Pool 会 emit 'error'；
// 不监听会导致整个进程崩溃（Web/Relay 常驻进程因此"掉线"）。记录后由 Pool 自动丢弃坏连接。
pool.on("error", (err) => {
  process.stderr.write(`[pg] idle client error: ${err.message}\n`);
});

export type Tx = pg.PoolClient;

// 在单个事务内执行回调，自动 BEGIN/COMMIT/ROLLBACK。
export async function withTransaction<T>(
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback error */
    }
    throw err;
  } finally {
    client.release();
  }
}
