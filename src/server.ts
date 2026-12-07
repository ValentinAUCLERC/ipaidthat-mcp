import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { IPaidThatApiError, IPaidThatClient } from "./client.js";
import type { AccessLevel, Config } from "./config.js";
import { serializeResult } from "./format.js";
import { accountTools } from "./tools/account.js";
import type { ToolAccess, ToolDefinition } from "./tools/common.js";
import { entryTools } from "./tools/entries.js";
import { exportTools } from "./tools/exports.js";
import { providerTools } from "./tools/providers.js";
import { referenceTools } from "./tools/reference.js";

export const SERVER_NAME = "ipaidthat-mcp";
export const SERVER_VERSION = "0.1.0";

export const ALL_TOOLS: readonly ToolDefinition[] = [
  ...accountTools,
  ...entryTools,
  ...providerTools,
  ...referenceTools,
  ...exportTools,
];

const ALLOWED: Record<AccessLevel, ReadonlySet<ToolAccess>> = {
  read: new Set(["read"]),
  write: new Set(["read", "write"]),
  full: new Set(["read", "write", "delete"]),
};

export function selectTools(config: Pick<Config, "access" | "toolsets">): ToolDefinition[] {
  return ALL_TOOLS.filter((tool) => ALLOWED[config.access].has(tool.access) && config.toolsets.has(tool.toolset));
}

export const INSTRUCTIONS = `iPaidThat (French pre-accounting and invoicing platform), API v5.
- "Entries" are documents: purchase and sales invoices, receipts, expense reports. type Debit = expense, Credit = revenue.
- IDs: find a third party with list_providers, a tag with list_tags, a user with list_users, then filter list_entries with those IDs. fFilter values come from list_entry_filter_choices: never guess them.
- list_entries returns the most recently added documents first; totalItems is the exact count. For named periods (last_month…) use datePeriod: the server turns it into exact start and end dates.
- entry_stats gives document COUNTS per status and month, and the payment dashboard; it gives no amounts.
- Tools that update, validate, pay, link or trash change real accounting data: use them only when the user explicitly asks.`;

export function createServer(config: Config, client = new IPaidThatClient(config)): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  for (const tool of selectTools(config)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: {
          title: tool.title,
          readOnlyHint: tool.access === "read",
          destructiveHint: tool.access === "delete",
          idempotentHint: tool.access === "read" || tool.idempotent === true,
          openWorldHint: true,
        },
      },
      async (args: Record<string, unknown>) => runTool(tool, args, client, config.maxResultChars),
    );
  }
  return server;
}

export async function runTool(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  client: IPaidThatClient,
  maxResultChars = 25_000,
): Promise<CallToolResult> {
  try {
    const data = await tool.handler(args ?? {}, client);
    return { content: [{ type: "text", text: serializeResult(data, maxResultChars) }] };
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: JSON.stringify(errorEnvelope(err)) }] };
  }
}

export function errorEnvelope(err: unknown): {
  error: { code: string; message: string; status?: number; retryable: boolean };
} {
  if (err instanceof IPaidThatApiError) {
    return {
      error: { code: err.code, message: err.message, status: err.status || undefined, retryable: err.retryable },
    };
  }
  return {
    error: { code: "invalid_argument", message: err instanceof Error ? err.message : String(err), retryable: false },
  };
}
