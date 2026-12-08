// 迁移脚本：对目标库执行 db/schema.sql（幂等，可重复运行）。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool } from "../src/db/pool.js";

const here = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(here, "..", "db", "schema.sql"), "utf8");

async function main() {
  await pool.query(sql);
  process.stdout.write("[migrate] schema applied\n");
  await pool.end();
}

main().catch((e) => {
  process.stderr.write(`[migrate] failed: ${(e as Error).message}\n`);
  process.exit(1);
});
