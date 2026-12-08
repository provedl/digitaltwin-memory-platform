// PostgreSQL 连接池 + 事务助手。
import pg from "pg";

const { Pool } = pg;

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgres://postgres:postgres@localhost:5432/digitaltwin",
  max: Number(process.env.PG_POOL_MAX ?? 10),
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
