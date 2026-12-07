#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { createServer, selectTools, SERVER_VERSION } from "./server.js";

const log = (msg: string) => console.error(`[ipaidthat-mcp] ${msg}`);

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      log(err.message);
      process.exit(1);
    }
    throw err;
  }

  const server = createServer(config);
  await server.connect(new StdioServerTransport());
  // stdout is the MCP channel: logs go to stderr only.
  log(`v${SERVER_VERSION} ready on stdio — access=${config.access}, ${selectTools(config).length} tools`);

  const shutdown = () => process.exit(0);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("close", shutdown);
}

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
