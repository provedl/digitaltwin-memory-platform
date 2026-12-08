// 从 PostgreSQL 唯一事实源整库重建 Qdrant 语义索引（切换 embedding 模型或 EMBED_DIM 后执行）。
import { pool } from "../src/db/pool.js";
import { rebuildAllIndex } from "../src/app/qdrantProjection.js";

async function main() {
  const { indexed } = await rebuildAllIndex();
  process.stdout.write(`[reindex] rebuilt Qdrant collection with ${indexed} active assets\n`);
  await pool.end();
}

main().catch(async (e) => {
  process.stderr.write(`[reindex] failed: ${(e as Error).message}\n`);
  await pool.end().catch(() => {});
  process.exit(1);
});
