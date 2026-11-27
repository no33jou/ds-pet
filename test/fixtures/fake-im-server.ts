// A stand-in IM MCP server for test/im.test.ts: one push after the handshake, tools that echo or fail.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fake-sunny", version: "0" }, { capabilities: { tools: {}, experimental: { "claude/channel": {} } } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "send_message", inputSchema: { type: "object" } },
    { name: "send_sticker", inputSchema: { type: "object" } },
    ...(process.argv.includes("--old") ? [] : ["get_me", "send_voice", "create_sticker", "react", "get_users"].map((name) => ({ name, inputSchema: { type: "object" as const } }))),
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) =>
  params.name === "send_message"
    ? { content: [], structuredContent: { message_id: `echo:${(params.arguments as { text: string }).text}` } }
    : { content: [{ type: "text", text: "chat `group:9` is not allowed" }], isError: true },
);
server.oninitialized = () =>
  void server.notification({
    method: "notifications/claude/channel",
    params: { content: "hi", meta: { chat_id: "dm:7", message_id: "m1", user_id: "7", ts: "1", kind: "text" } },
  });
await server.connect(new StdioServerTransport());
