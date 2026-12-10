// 为 Web UI 开通专用只读 client（默认 client_id = web-ui）。
// - 注册/重置 client 并生成新 token（库里只存 hash，明文仅此一次）
// - 四类资产 can_read=true / can_write=false，不授予任何写操作
// - 把 WEB_CLIENT_ID / WEB_CLIENT_TOKEN 写入项目根目录 .env（npm run web 与 docker-compose 都会读取）
// 用法：npm run web:setup [-- --client-id=web-ui] [-- --no-env]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pool } from "../src/db/pool.js";
import { registerClient } from "../src/app/clientService.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const clientId = arg("client-id") ?? process.env.WEB_CLIENT_ID ?? "web-ui";
const writeEnv = !process.argv.includes("--no-env");

function upsertEnv(file: string, kv: Record<string, string>) {
  let text = existsSync(file)
    ? readFileSync(file, "utf8")
    : existsSync(join(root, "env.sample.txt"))
      ? readFileSync(join(root, "env.sample.txt"), "utf8")
      : "";
  for (const [k, v] of Object.entries(kv)) {
    const re = new RegExp(`^${k}=.*$`, "m");
    text = re.test(text) ? text.replace(re, `${k}=${v}`) : `${text.replace(/\s*$/, "")}\n${k}=${v}\n`;
  }
  writeFileSync(file, text, "utf8");
}

async function main() {
  const { token } = await registerClient({
    client_id: clientId,
    display_name: "Web UI (read-only)",
    provider: "web",
    rate_limit_per_min: 600, // UI 一屏会并发多个读请求，给足余量
  });
  await pool.query(
    `INSERT INTO client_policies (client_id, asset_type, can_read, can_write, max_sensitivity, allowed_ops, can_publish_skill, auto_commit)
     SELECT $1, t, true, false, 'normal', '{}', false, false
       FROM unnest(ARRAY['memory','knowledge','experience','skill']::asset_type[]) AS t
     ON CONFLICT (client_id, asset_type) DO UPDATE
       SET can_read=true, can_write=false, allowed_ops='{}', can_publish_skill=false, auto_commit=false, updated_at=now()`,
    [clientId],
  );
  await pool.end();

  process.stdout.write(`[web:setup] client '${clientId}' provisioned (read-only on memory/knowledge/experience/skill)\n`);
  if (writeEnv) {
    upsertEnv(join(root, ".env"), { WEB_CLIENT_ID: clientId, WEB_CLIENT_TOKEN: token });
    process.stdout.write(`[web:setup] WEB_CLIENT_ID / WEB_CLIENT_TOKEN written to .env — restart the web server to apply\n`);
  } else {
    process.stdout.write(`WEB_CLIENT_ID=${clientId}\nWEB_CLIENT_TOKEN=${token}\n`);
  }
}

main().catch(async (e) => {
  const err = e as NodeJS.ErrnoException;
  process.stderr.write(`[web:setup] failed: ${err.message || err.code}\n`);
  await pool.end().catch(() => {});
  process.exit(1);
});
