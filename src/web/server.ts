// Web UI HTTP Server — 记忆资产管理界面（只读）
// GET  /                                                          → HTML UI
// GET  /api/health                                                → DB 连通性 + Web client 鉴权自检（驱动前端连接状态）
// GET  /api/assets?twin_id=&asset_type=&status=&limit=&offset=    → list
// GET  /api/assets/:id                                            → single asset
// GET  /api/assets/:id/history                                    → version history
// GET  /api/search?twin_id=&q=&asset_type=&limit=                 → semantic search
// GET  /api/review?twin_id=&asset_type=&include_resolved=         → pending review list
// GET  /api/stats?twin_id=                                        → counts per type/status
// GET  /api/twins                                                 → twin 列表（含资产数）
//
// 读接口统一经 Application Layer，以 WEB_CLIENT_ID/WEB_CLIENT_TOKEN 身份通过 client 闸门。
// 服务层返回 { denied, reason } 时转成 401/403，避免前端把鉴权失败误当成「暂无数据」。
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { pool } from "../db/pool.js";
import * as repo from "../db/repository.js";
import * as read from "../app/readService.js";
import { getHistory } from "../app/historyService.js";
import { listReviews } from "../app/reviewService.js";
import { authenticateClient } from "../app/clientAuth.js";
import { AssetType } from "../domain/contracts.js";

const PORT = Number(process.env.WEB_PORT ?? 8080);
const HOST = process.env.WEB_HOST ?? "0.0.0.0";
const WEB_CLIENT_ID = process.env.WEB_CLIENT_ID || process.env.MCP_CLIENT_ID || "web-ui";
const WEB_CLIENT_TOKEN = process.env.WEB_CLIENT_TOKEN || process.env.MCP_CLIENT_TOKEN || "";

const __dir = dirname(fileURLToPath(import.meta.url));

class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

function json(res: ServerResponse, data: unknown, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function parseUrl(req: IncomingMessage) {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
}

// 服务层 denied → HTTP 错误码：身份类问题 401，权限/不存在 403/404
function unwrap<T>(result: T): T {
  if (result && typeof result === "object" && (result as { denied?: unknown }).denied === true) {
    const reason = String((result as { reason?: unknown }).reason ?? "denied");
    if (/token|revoked or unknown/.test(reason)) throw new HttpError(401, reason, "auth");
    if (/rate limit/.test(reason)) throw new HttpError(429, reason, "rate_limit");
    if (/not found/.test(reason)) throw new HttpError(404, reason, "not_found");
    throw new HttpError(403, reason, "forbidden");
  }
  return result;
}

function intParam(q: URLSearchParams, key: string, def: number, max: number): number {
  const raw = q.get(key);
  if (raw === null || raw === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `invalid ${key}`);
  return Math.min(Math.floor(n), max);
}

function assetTypeParam(q: URLSearchParams): AssetType | undefined {
  const v = q.get("asset_type");
  if (!v) return undefined;
  const p = AssetType.safeParse(v);
  if (!p.success) throw new HttpError(400, `invalid asset_type '${v}'`);
  return p.data;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function assetIdParam(raw: string): string {
  const id = decodeURIComponent(raw);
  if (!UUID_RE.test(id)) throw new HttpError(400, "invalid asset id");
  return id;
}

// 健康检查：DB 可达 + Web client 身份可用（不计入限流）
async function health() {
  const out: {
    ok: boolean;
    db: { ok: boolean; error?: string };
    auth: { ok: boolean; client_id: string; token_configured: boolean; readable_types: string[]; error?: string };
  } = {
    ok: false,
    db: { ok: false },
    auth: { ok: false, client_id: WEB_CLIENT_ID, token_configured: WEB_CLIENT_TOKEN !== "", readable_types: [] },
  };
  let c;
  try {
    c = await pool.connect();
    await c.query("SELECT 1");
    out.db.ok = true;
    const client = await repo.getClient(c, WEB_CLIENT_ID);
    const g = authenticateClient(client, WEB_CLIENT_ID, WEB_CLIENT_TOKEN, { countRateLimit: false });
    if (g.ok) {
      out.auth.readable_types = await repo.getReadableAssetTypes(c, WEB_CLIENT_ID);
      out.auth.ok = out.auth.readable_types.length > 0;
      if (!out.auth.ok) out.auth.error = `client '${WEB_CLIENT_ID}' has no read permission on any asset type`;
    } else {
      out.auth.error = g.reason;
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    // Node 的 AggregateError（localhost 同时解析 ::1/127.0.0.1 均拒绝）message 为空，退回 code
    if (!out.db.ok) out.db.error = err.message || err.code || String(e);
    else out.auth.error = (e as Error).message;
  } finally {
    c?.release();
  }
  out.ok = out.db.ok && out.auth.ok;
  return out;
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = url.pathname;
  const q = url.searchParams;
  if (req.method !== "GET") throw new HttpError(405, "Method Not Allowed");

  if (path === "/api/health") {
    const h = await health();
    return json(res, h, h.db.ok ? 200 : 503);
  }

  // GET /api/assets
  if (path === "/api/assets") {
    const twin_id = q.get("twin_id") ?? "";
    if (!twin_id) throw new HttpError(400, "twin_id required");
    const asset_type = assetTypeParam(q);
    const status = q.get("status") || undefined;
    const result = await read.listAssets(
      WEB_CLIENT_ID,
      {
        twin_id,
        ...(asset_type ? { asset_type } : {}),
        ...(status ? { status } : {}),
        limit: intParam(q, "limit", 50, 200),
        offset: intParam(q, "offset", 0, 1_000_000),
      },
      { token: WEB_CLIENT_TOKEN },
    );
    return json(res, unwrap(result));
  }

  // GET /api/assets/:id/history
  const histMatch = path.match(/^\/api\/assets\/([^/]+)\/history$/);
  if (histMatch) {
    const result = await getHistory(WEB_CLIENT_ID, assetIdParam(histMatch[1]!), { token: WEB_CLIENT_TOKEN });
    return json(res, unwrap(result));
  }

  // GET /api/assets/:id
  const assetMatch = path.match(/^\/api\/assets\/([^/]+)$/);
  if (assetMatch) {
    const result = await read.readAsset(WEB_CLIENT_ID, assetIdParam(assetMatch[1]!), { token: WEB_CLIENT_TOKEN });
    return json(res, unwrap(result));
  }

  // GET /api/search
  if (path === "/api/search") {
    const twin_id = q.get("twin_id") ?? "";
    const query = (q.get("q") ?? "").trim();
    if (!twin_id || !query) throw new HttpError(400, "twin_id and q required");
    const assetType = assetTypeParam(q);
    try {
      const result = await read.search(
        WEB_CLIENT_ID,
        twin_id,
        query,
        { ...(assetType ? { assetType } : {}), limit: intParam(q, "limit", 20, 100) },
        { token: WEB_CLIENT_TOKEN },
      );
      return json(res, unwrap(result));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      const err = e as NodeJS.ErrnoException;
      const dbOk = await pool.query("SELECT 1").then(() => true, () => false);
      if (dbOk) {
        throw new HttpError(
          503,
          `semantic search unavailable (${err.message || err.code || "upstream error"})`,
          "search_unavailable",
        );
      }
      throw e;
    }
  }

  // GET /api/review
  if (path === "/api/review") {
    const asset_type = assetTypeParam(q);
    const result = await listReviews(
      {
        ...(q.get("twin_id") ? { twin_id: q.get("twin_id")! } : {}),
        ...(asset_type ? { asset_type } : {}),
        include_resolved: q.get("include_resolved") === "true",
        limit: intParam(q, "limit", 50, 200),
      },
      { clientId: WEB_CLIENT_ID, auth: { token: WEB_CLIENT_TOKEN } },
    );
    return json(res, unwrap(result));
  }

  // GET /api/stats
  if (path === "/api/stats") {
    const twin_id = q.get("twin_id");
    const whereClause = twin_id ? "WHERE twin_id = $1" : "";
    const params = twin_id ? [twin_id] : [];
    const { rows } = await pool.query(
      `SELECT asset_type, status, COUNT(*)::int as count FROM assets ${whereClause} GROUP BY asset_type, status ORDER BY asset_type, status`,
      params,
    );
    const { rows: pend } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM pending_reviews WHERE resolved_at IS NULL ${twin_id ? "AND twin_id = $1" : ""}`,
      params,
    );
    return json(res, { counts: rows, pending_reviews: pend[0]?.count ?? 0 });
  }

  // GET /api/twins
  if (path === "/api/twins") {
    const { rows } = await pool.query(
      `SELECT twin_id, MIN(created_at) AS first_seen, MAX(updated_at) AS last_updated, COUNT(*)::int AS asset_count
         FROM assets GROUP BY twin_id ORDER BY last_updated DESC LIMIT 500`,
    );
    return json(res, rows);
  }

  throw new HttpError(404, "Not Found");
}

// index.html 启动时读一次；WEB_DEV=1 时每次重读便于调试
let htmlCache: string | null = null;
function loadHtml(): string {
  if (htmlCache && process.env.WEB_DEV !== "1") return htmlCache;
  htmlCache = readFileSync(join(__dir, "index.html"), "utf8").replace(/^\uFEFF/, "");
  return htmlCache;
}

const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = parseUrl(req);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end();
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, url);
    } catch (e) {
      if (e instanceof HttpError) {
        json(res, { error: e.message, ...(e.code ? { code: e.code } : {}) }, e.status);
      } else {
        const err = e as NodeJS.ErrnoException;
        const dbDown = ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "57P01", "57P03"].includes(err.code ?? "");
        process.stderr.write(`[web] ${req.method} ${url.pathname} failed: ${err.message || err.code}\n`);
        json(res, { error: dbDown ? `database unavailable (${err.code})` : err.message || "internal error", code: dbDown ? "db_down" : "internal" }, dbDown ? 503 : 500);
      }
    }
    return;
  }

  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(loadHtml());
    } catch {
      res.writeHead(404);
      res.end("index.html not found");
    }
    return;
  }

  if (url.pathname === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404);
  res.end("Not Found");
});

httpServer.on("error", (e: NodeJS.ErrnoException) => {
  process.stderr.write(
    e.code === "EADDRINUSE"
      ? `[web] port ${PORT} already in use — set WEB_PORT to another port\n`
      : `[web] server error: ${e.message}\n`,
  );
  process.exit(1);
});

httpServer.listen(PORT, HOST, () => {
  const shown = HOST === "0.0.0.0" || HOST === "::" ? "localhost" : HOST;
  process.stderr.write(`[web] DigitalTwin Memory UI listening on http://${shown}:${PORT}  (client=${WEB_CLIENT_ID}, token=${WEB_CLIENT_TOKEN ? "set" : "NOT SET"})\n`);
  // 启动自检：提前在日志暴露最常见的「连不上」原因
  health()
    .then((h) => {
      if (!h.db.ok) process.stderr.write(`[web] WARN database unreachable: ${h.db.error}\n`);
      else if (!h.auth.ok) process.stderr.write(`[web] WARN web client auth failed: ${h.auth.error} — run \`npm run web:setup\` to provision a read-only web client\n`);
    })
    .catch(() => {});
});
