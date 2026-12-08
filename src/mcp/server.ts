// MCP Server (stdio) — 第 0 节 MCP 层。
// 职责：注册读/写 Tools、校验 client 身份、把 Tool 调用翻译成 WriteRequest 交给 Application Layer。
// 严禁在此写 SQL 或直连 DB。
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WRITE_TOOLS, toolInputShape } from "./writeTools.js";
import { handleWrite } from "../app/writeService.js";
import { AssetType, type WriteRequest } from "../domain/contracts.js";
import * as read from "../app/readService.js";
import { getHistory, diff } from "../app/historyService.js";
import { listReviews, getReview } from "../app/reviewService.js";

// client 身份：stdio 场景下由启动环境注入（第 10 节决策4）。
// Token 由 Application 层按 token_hash 比对；此处仅透传 client_id + 明文 token。
const CLIENT_ID = process.env.MCP_CLIENT_ID ?? "";
const CLIENT_TOKEN = process.env.MCP_CLIENT_TOKEN ?? "";
if (!CLIENT_ID) {
  process.stderr.write("[mcp] MCP_CLIENT_ID 未设置，所有写入将被 Application 层拒绝\n");
}

const server = new McpServer({
  name: "digitaltwin-memory",
  version: "0.1.0",
});

type ToolArgs = {
  twin_id: string;
  asset_id: string | null;
  expected_revision: number | null;
  payload: Record<string, unknown>;
  idempotency_key: string;
  business_key: string | null;
  sensitivity: "normal" | "core" | "sensitive";
  provenance: {
    provider: string;
    origin_type: "user_stated" | "user_executed" | "ai_proposed" | "observed";
    conversation_ref: string | null;
    evidence_refs: string[];
  };
};

for (const tool of WRITE_TOOLS) {
  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: toolInputShape,
    },
    async (args: ToolArgs) => {
      // 翻译 Tool 调用 → 统一 WriteRequest
      const req: WriteRequest = {
        twin_id: args.twin_id,
        client_id: CLIENT_ID,
        asset_type: tool.assetType,
        asset_id: args.asset_id,
        operation: tool.forceOperation ?? tool.operation,
        payload: { ...args.payload, ...(tool.forcePayload ?? {}) },
        expected_revision: args.expected_revision,
        idempotency_key: args.idempotency_key,
        provenance: {
          provider: args.provenance.provider,
          client_id: CLIENT_ID,
          origin_type: args.provenance.origin_type,
          conversation_ref: args.provenance.conversation_ref,
          evidence_refs: args.provenance.evidence_refs,
          created_at: new Date().toISOString(),
        },
        requested_at: new Date().toISOString(),
        business_key: args.business_key,
        sensitivity: args.sensitivity,
      };

      const result = await handleWrite(req, { token: CLIENT_TOKEN });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        structuredContent: result as unknown as Record<string, unknown>,
        isError: result.status === "failed" || result.status === "rejected",
      };
    },
  );
}

// ── Read Tools（让 MCP 成为双向接口，规划第 203 行）────────
// 结果统一包装：被权限拒绝（denied）标为 isError，供调用方区分。
function wrap(result: unknown) {
  const isDenied =
    typeof result === "object" && result !== null && "denied" in (result as object);
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    structuredContent: result as Record<string, unknown>,
    isError: isDenied,
  };
}

server.registerTool(
  "asset_read",
  { description: "读取单条资产（需 can_read）", inputSchema: { asset_id: z.string().uuid() } },
  async (a: { asset_id: string }) =>
    wrap(await read.readAsset(CLIENT_ID, a.asset_id, { token: CLIENT_TOKEN })),
);

server.registerTool(
  "asset_list",
  {
    description: "按 twin 列出资产（默认 active，需 can_read）",
    inputSchema: {
      twin_id: z.string().uuid(),
      asset_type: AssetType.optional(),
      status: z.string().optional(),
      limit: z.number().int().positive().max(200).optional(),
      offset: z.number().int().nonnegative().optional(),
    },
  },
  async (a: {
    twin_id: string;
    asset_type?: AssetType | undefined;
    status?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  }) => wrap(await read.listAssets(CLIENT_ID, a, { token: CLIENT_TOKEN })),
);

server.registerTool(
  "asset_search",
  {
    description: "语义检索资产（Qdrant 索引 → 回主库读，需 can_read）",
    inputSchema: {
      twin_id: z.string().uuid(),
      query: z.string().min(1),
      asset_type: AssetType.optional(),
      limit: z.number().int().positive().max(100).optional(),
    },
  },
  async (a: {
    twin_id: string;
    query: string;
    asset_type?: AssetType | undefined;
    limit?: number | undefined;
  }) =>
    wrap(
      await read.search(
        CLIENT_ID, a.twin_id, a.query,
        {
          ...(a.asset_type ? { assetType: a.asset_type } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
        },
        { token: CLIENT_TOKEN },
      ),
    ),
);

server.registerTool(
  "asset_history",
  { description: "查资产版本历史（规划第 6 节）", inputSchema: { asset_id: z.string().uuid() } },
  async (a: { asset_id: string }) =>
    wrap(await getHistory(CLIENT_ID, a.asset_id, { token: CLIENT_TOKEN })),
);

server.registerTool(
  "asset_diff",
  {
    description: "比较资产两个版本的差异（规划第 6 节）",
    inputSchema: {
      asset_id: z.string().uuid(),
      from_revision: z.number().int().positive(),
      to_revision: z.number().int().positive(),
    },
  },
  async (a: { asset_id: string; from_revision: number; to_revision: number }) =>
    wrap(await diff(CLIENT_ID, a.asset_id, a.from_revision, a.to_revision, { token: CLIENT_TOKEN })),
);

server.registerTool(
  "review_list",
  {
    description: "列出待审队列（默认未决）",
    inputSchema: {
      twin_id: z.string().uuid().optional(),
      asset_type: AssetType.optional(),
      level: z.string().optional(),
      include_resolved: z.boolean().optional(),
      limit: z.number().int().positive().max(200).optional(),
    },
  },
  async (a: {
    twin_id?: string | undefined;
    asset_type?: AssetType | undefined;
    level?: string | undefined;
    include_resolved?: boolean | undefined;
    limit?: number | undefined;
  }) => wrap(await listReviews(a, { clientId: CLIENT_ID, auth: { token: CLIENT_TOKEN } })),
);

server.registerTool(
  "review_detail",
  { description: "查单条待审详情（含请求快照与证据）", inputSchema: { operation_id: z.string().uuid() } },
  async (a: { operation_id: string }) =>
    wrap(await getReview(a.operation_id, { clientId: CLIENT_ID, auth: { token: CLIENT_TOKEN } })),
);

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(
  `[mcp] digitaltwin-memory server up, ${WRITE_TOOLS.length} write tools + 7 read tools registered\n`,
);
