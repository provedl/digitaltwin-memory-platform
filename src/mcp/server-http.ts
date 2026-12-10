// MCP Server (HTTP) — 支持远程客户端通过网络连接。
// 在 stdio 版基础上换成 StreamableHTTPServerTransport，逻辑完全相同。
// 启动：npm run mcp:http   或   MCP_PORT=3001 npm run mcp:http
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { WRITE_TOOLS, buildToolInputShape } from "./writeTools.js";
import { handleWrite } from "../app/writeService.js";
import {
  AssetStatus,
  AssetType,
  type OriginType,
  type Sensitivity,
  type WriteOperation,
  type WriteRequest,
} from "../domain/contracts.js";
import * as read from "../app/readService.js";
import { getHistory, diff, rollback } from "../app/historyService.js";
import { listReviews, getReview } from "../app/reviewService.js";

const PORT = Number(process.env.MCP_PORT ?? 3001);
// 每个 session 对应一个独立的 McpServer + Transport 实例（有状态模式）
const sessions = new Map<string, { server: McpServer; transport: StreamableHTTPServerTransport }>();

function buildMcpServer(clientId: string, clientToken: string): McpServer {
  const server = new McpServer({ name: "digitaltwin-memory", version: "0.1.0" });

  type ToolArgs = {
    twin_id: string;
    asset_id: string | null;
    expected_revision: number | null;
    payload: Record<string, unknown>;
    idempotency_key: string;
    business_key: string | null;
    sensitivity?: Sensitivity | undefined;
    mode?: WriteOperation | undefined;
    provenance: {
      provider: string;
      origin_type: OriginType;
      conversation_ref: string | null;
      evidence_refs: string[];
    };
  };

  for (const tool of WRITE_TOOLS) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: buildToolInputShape(tool) },
      async (rawArgs: Record<string, unknown>) => {
        const args = rawArgs as unknown as ToolArgs;
        const req: WriteRequest = {
          twin_id: args.twin_id,
          client_id: clientId,
          asset_type: tool.assetType,
          asset_id: args.asset_id,
          operation: tool.forceOperation ?? args.mode ?? tool.operation,
          payload: { ...(args.payload ?? {}), ...(tool.forcePayload ?? {}) },
          expected_revision: args.expected_revision,
          idempotency_key: args.idempotency_key,
          provenance: {
            provider: args.provenance.provider,
            client_id: clientId,
            origin_type: args.provenance.origin_type,
            conversation_ref: args.provenance.conversation_ref,
            evidence_refs: args.provenance.evidence_refs,
            created_at: new Date().toISOString(),
          },
          requested_at: new Date().toISOString(),
          business_key: args.business_key,
          ...(args.sensitivity !== undefined ? { sensitivity: args.sensitivity } : {}),
        };
        const result = await handleWrite(req, { token: clientToken });
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
          structuredContent: result as unknown as Record<string, unknown>,
          isError: result.status === "failed" || result.status === "rejected",
        };
      },
    );
  }

  function wrap(result: unknown) {
    let isErr = false;
    if (typeof result === "object" && result !== null) {
      if ("denied" in result || "error" in result) isErr = true;
      else if ("status" in result) {
        const st = (result as { status?: unknown }).status;
        isErr = st === "failed" || st === "rejected";
      }
    }
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      structuredContent:
        typeof result === "object" && result !== null && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : { items: result },
      isError: isErr,
    };
  }

  server.registerTool("asset_read",
    { description: "读取单条资产", inputSchema: { asset_id: z.string().uuid() } },
    async (a: { asset_id: string }) => wrap(await read.readAsset(clientId, a.asset_id, { token: clientToken })),
  );
  server.registerTool("asset_list",
    { description: "按 twin 列出资产", inputSchema: { twin_id: z.string().uuid(), asset_type: AssetType.optional(), status: AssetStatus.optional(), limit: z.number().int().positive().max(200).optional(), offset: z.number().int().nonnegative().optional() } },
    async (rawA: Record<string, unknown>) =>
      wrap(await read.listAssets(clientId, rawA as Parameters<typeof read.listAssets>[1], { token: clientToken })),
  );
  server.registerTool("asset_search",
    { description: "语义检索资产", inputSchema: { twin_id: z.string().uuid(), query: z.string().min(1), asset_type: AssetType.optional(), limit: z.number().int().positive().max(100).optional() } },
    async (rawA: Record<string, unknown>) => { const aa = rawA as { twin_id: string; query: string; asset_type?: AssetType; limit?: number };
      return wrap(await read.search(clientId, aa.twin_id, aa.query, { ...(aa.asset_type ? { assetType: aa.asset_type } : {}), ...(aa.limit !== undefined ? { limit: aa.limit } : {}) }, { token: clientToken })); },
  );
  server.registerTool("asset_history",
    { description: "查资产版本历史", inputSchema: { asset_id: z.string().uuid() } },
    async (a: { asset_id: string }) => wrap(await getHistory(clientId, a.asset_id, { token: clientToken })),
  );
  server.registerTool("asset_diff",
    { description: "比较两个版本差异", inputSchema: { asset_id: z.string().uuid(), from_revision: z.number().int().positive(), to_revision: z.number().int().positive() } },
    async (a: { asset_id: string; from_revision: number; to_revision: number }) =>
      wrap(await diff(clientId, a.asset_id, a.from_revision, a.to_revision, { token: clientToken })),
  );
  server.registerTool("asset_rollback",
    { description: "回滚到历史版本", inputSchema: { asset_id: z.string().uuid(), target_revision: z.number().int().positive() } },
    async (a: { asset_id: string; target_revision: number }) =>
      wrap(await rollback(a.asset_id, a.target_revision, clientId, { token: clientToken })),
  );
  server.registerTool("review_list",
    { description: "列出待审队列", inputSchema: { twin_id: z.string().uuid().optional(), asset_type: AssetType.optional(), level: z.string().optional(), include_resolved: z.boolean().optional(), limit: z.number().int().positive().max(200).optional() } },
    async (rawA: Record<string, unknown>) =>
      wrap(await listReviews(rawA as Parameters<typeof listReviews>[0], { clientId, auth: { token: clientToken } })),
  );
  server.registerTool("review_detail",
    { description: "查单条待审详情", inputSchema: { operation_id: z.string().uuid() } },
    async (a: { operation_id: string }) =>
      wrap(await getReview(a.operation_id, { clientId, auth: { token: clientToken } })),
  );

  return server;
}

// 从请求头读取 client_id / token（允许每个连接使用不同身份）
// Header: X-MCP-Client-Id 和 X-MCP-Client-Token
// 若未传则回退到环境变量（兼容单 client 场景）
function getClientAuth(req: IncomingMessage) {
  return {
    clientId: (req.headers["x-mcp-client-id"] as string | undefined) ?? process.env.MCP_CLIENT_ID ?? "",
    clientToken: (req.headers["x-mcp-client-token"] as string | undefined) ?? process.env.MCP_CLIENT_TOKEN ?? "",
  };
}

const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  // CORS — 开发阶段全放，生产请改成白名单
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Mcp-Session-Id, X-MCP-Client-Id, X-MCP-Client-Token");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  if (url.pathname !== "/mcp") {
    res.writeHead(404); res.end("Not Found"); return;
  }

  // DELETE — 客户端主动关闭 session
  if (req.method === "DELETE") {
    const sid = req.headers["mcp-session-id"] as string | undefined;
    if (sid && sessions.has(sid)) {
      const s = sessions.get(sid)!;
      await s.transport.close();
      sessions.delete(sid);
    }
    res.writeHead(200); res.end(); return;
  }

  if (req.method === "GET" || req.method === "POST") {
    const sid = req.headers["mcp-session-id"] as string | undefined;

    // GET: SSE 重连 或 新 session 建立时的 SSE stream
    if (req.method === "GET") {
      if (!sid || !sessions.has(sid)) { res.writeHead(400); res.end("No session"); return; }
      await sessions.get(sid)!.transport.handleRequest(req, res);
      return;
    }

    // POST: 新 initialize 或已有 session 的消息
    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      await new Promise<void>((ok, fail) => {
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", ok);
        req.on("error", fail);
      });
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      res.writeHead(400); res.end("Bad JSON"); return;
    }

    const isInit = isInitializeRequest(body);

    if (!isInit && sid && sessions.has(sid)) {
      await sessions.get(sid)!.transport.handleRequest(req, res, body);
      return;
    }

    if (isInit) {
      const { clientId, clientToken } = getClientAuth(req);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSid) => {
          sessions.set(newSid, { server: mcpServer, transport });
          process.stderr.write(`[mcp-http] session ${newSid} opened (client=${clientId})
`);
        },
        onsessionclosed: (closedSid) => {
          sessions.delete(closedSid);
          process.stderr.write(`[mcp-http] session ${closedSid} closed
`);
        },
      });
      const mcpServer = buildMcpServer(clientId, clientToken);
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }

    res.writeHead(400); res.end("Bad Request"); return;
  }

  res.writeHead(405); res.end("Method Not Allowed");
});

httpServer.listen(PORT, "0.0.0.0", () => {
  process.stderr.write(`[mcp-http] digitaltwin-memory HTTP server listening on 0.0.0.0:${PORT}\n`);
  process.stderr.write(`[mcp-http] MCP endpoint: http://<this-host-ip>:${PORT}/mcp\n`);
  process.stderr.write(`[mcp-http] ${WRITE_TOOLS.length} write tools + 8 read/history tools registered per session\n`);
});
