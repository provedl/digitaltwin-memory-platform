// Web UI HTTP Server — 记忆资产管理界面
// GET  /           → HTML UI
// GET  /api/assets?twin_id=&asset_type=&status=&limit=&offset=  → list
// GET  /api/assets/:id                                          → single asset
// GET  /api/assets/:id/history                                  → version history
// GET  /api/search?twin_id=&q=&asset_type=&limit=              → semantic search
// GET  /api/review?twin_id=&asset_type=&include_resolved=      → pending review list
// GET  /api/stats?twin_id=                                      → counts per type/status
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { pool } from "../db/pool.js";
import * as read from "../app/readService.js";
import { getHistory } from "../app/historyService.js";
import { listReviews } from "../app/reviewService.js";

const PORT = Number(process.env.WEB_PORT ?? 8080);
const WEB_CLIENT_ID = process.env.WEB_CLIENT_ID ?? process.env.MCP_CLIENT_ID ?? "claude";
const WEB_CLIENT_TOKEN = process.env.WEB_CLIENT_TOKEN ?? process.env.MCP_CLIENT_TOKEN ?? "";

const __dir = dirname(fileURLToPath(import.meta.url));

function json(res: ServerResponse, data: unknown, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(body);
}

function parseUrl(req: IncomingMessage) {
  return new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = url.pathname;
  const q = url.searchParams;

  // GET /api/assets
  if (path === "/api/assets" && req.method === "GET") {
    const twin_id = q.get("twin_id") ?? "";
    if (!twin_id) return json(res, { error: "twin_id required" }, 400);
    const result = await read.listAssets(
      WEB_CLIENT_ID,
      {
        twin_id,
        ...(q.has("asset_type") ? { asset_type: q.get("asset_type")! as never } : {}),
        ...(q.has("status") ? { status: q.get("status")! as never } : {}),
        ...(q.has("limit") ? { limit: Number(q.get("limit")!) } : { limit: 50 }),
        ...(q.has("offset") ? { offset: Number(q.get("offset")!) } : {}),
      },
      { token: WEB_CLIENT_TOKEN },
    );
    return json(res, result);
  }

  // GET /api/assets/:id/history
  const histMatch = path.match(/^\/api\/assets\/([^/]+)\/history$/);
  if (histMatch && req.method === "GET") {
    const result = await getHistory(WEB_CLIENT_ID, histMatch[1]!, { token: WEB_CLIENT_TOKEN });
    return json(res, result);
  }

  // GET /api/assets/:id
  const assetMatch = path.match(/^\/api\/assets\/([^/]+)$/);
  if (assetMatch && req.method === "GET") {
    const result = await read.readAsset(WEB_CLIENT_ID, assetMatch[1]!, { token: WEB_CLIENT_TOKEN });
    return json(res, result);
  }

  // GET /api/search
  if (path === "/api/search" && req.method === "GET") {
    const twin_id = q.get("twin_id") ?? "";
    const query = q.get("q") ?? "";
    if (!twin_id || !query) return json(res, { error: "twin_id and q required" }, 400);
    const result = await read.search(
      WEB_CLIENT_ID, twin_id, query,
      {
        ...(q.has("asset_type") ? { assetType: q.get("asset_type") as never } : {}),
        ...(q.has("limit") ? { limit: Number(q.get("limit")!) } : {}),
      },
      { token: WEB_CLIENT_TOKEN },
    );
    return json(res, result);
  }

  // GET /api/review
  if (path === "/api/review" && req.method === "GET") {
    const result = await listReviews(
      {
        ...(q.has("twin_id") ? { twin_id: q.get("twin_id")! } : {}),
        ...(q.has("asset_type") ? { asset_type: q.get("asset_type") as never } : {}),
        include_resolved: q.get("include_resolved") === "true",
        limit: q.has("limit") ? Number(q.get("limit")!) : 50,
      },
      { clientId: WEB_CLIENT_ID, auth: { token: WEB_CLIENT_TOKEN } },
    );
    return json(res, result);
  }

  // GET /api/stats
  if (path === "/api/stats" && req.method === "GET") {
    const twin_id = q.get("twin_id");
    const whereClause = twin_id ? "WHERE twin_id = $1" : "";
    const params = twin_id ? [twin_id] : [];
    const { rows } = await pool.query(
      `SELECT asset_type, status, COUNT(*)::int as count FROM assets ${whereClause} GROUP BY asset_type, status ORDER BY asset_type, status`,
      params,
    );
    // Also get distinct twin_ids
    const { rows: twins } = await pool.query(
      "SELECT DISTINCT twin_id FROM assets ORDER BY twin_id LIMIT 100",
    );
    return json(res, { counts: rows, twins: twins.map((r: { twin_id: string }) => r.twin_id) });
  }

  // GET /api/twins
  if (path === "/api/twins" && req.method === "GET") {
    const { rows } = await pool.query(
      "SELECT DISTINCT twin_id, MIN(created_at) as first_seen, MAX(updated_at) as last_updated, COUNT(*)::int as asset_count FROM assets GROUP BY twin_id ORDER BY last_updated DESC LIMIT 100",
    );
    return json(res, rows);
  }

  return json(res, { error: "Not Found" }, 404);
}

const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = parseUrl(req);

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
    res.end(); return;
  }

  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, url);
    } catch (e) {
      json(res, { error: (e as Error).message }, 500);
    }
    return;
  }

  // Serve the UI HTML
  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      const html = readFileSync(join(__dir, "index.html"), "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } catch {
      res.writeHead(404); res.end("index.html not found");
    }
    return;
  }

  res.writeHead(404); res.end("Not Found");
});

httpServer.listen(PORT, "0.0.0.0", () => {
  process.stderr.write(`[web] DigitalTwin Memory UI listening on http://0.0.0.0:${PORT}\n`);
});
