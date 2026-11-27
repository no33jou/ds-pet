import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Config } from "../config.ts";
import { logger, logLine } from "../log.ts";
import type { ChannelParams } from "./inbound.ts";

const log = logger("im");

/** How to start the IM MCP server: `im.command` in the config; there is no default. */
export function imCommand(config: Pick<Config, "im">): string[] {
  if (!config.im?.command?.length) throw new Error('config 里没有 im.command：填启动 IM MCP server 的命令，例如 ["/path/to/im-server", "serve"]');
  return config.im.command;
}

/** The IM server contract the pet is written against (README「IM 接入」); a server without it fails at start, not mid-chat. */
export const requiredTools = ["get_me", "send_message", "send_sticker", "send_voice", "create_sticker", "react", "get_users"];

/**
 * The IM MCP server over stdio: tool calls out, `notifications/claude/channel` in. One child process per
 * pet; when it dies `closed` resolves and the pet exits so launchd restarts both together.
 */
export class Im {
  #client: Client;
  readonly closed: Promise<void>;

  private constructor(client: Client, closed: Promise<void>) {
    this.#client = client;
    this.closed = closed;
  }

  static async start(command: string[], onChannel: (params: ChannelParams) => void): Promise<Im> {
    const [cmd, ...args] = command;
    if (!cmd) throw new Error("im.command is empty");
    const client = new Client({ name: "ds-pet", version: "0.1.0" });
    const closed = new Promise<void>((resolve) => (client.onclose = resolve));
    client.fallbackNotificationHandler = async (notification) => {
      if (notification.method === "notifications/claude/channel") onChannel(notification.params as ChannelParams);
    };
    // The IM server's own log lines join the pet's daily file instead of the process's inherited stderr.
    const transport = new StdioClientTransport({ command: cmd, args, stderr: "pipe" });
    createInterface({ input: transport.stderr as NodeJS.ReadableStream }).on("line", (line) => logLine(line, true));
    await client.connect(transport);
    const server = client.getServerVersion();
    const { tools } = await client.listTools();
    const missing = requiredTools.filter((name) => !tools.some((tool) => tool.name === name));
    if (missing.length > 0) {
      await client.close();
      throw new Error(`IM server ${server?.name ?? "?"} ${server?.version ?? "?"} (${cmd}) lacks ${missing.join(", ")}; it must provide ${requiredTools.join(", ")}`);
    }
    log.info("IM server connected", { command: command.join(" "), name: server?.name, version: server?.version });
    return new Im(client, closed);
  }

  /** A tool's structured result; a tool-level error (`isError`) throws with its message. */
  async call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const result = await this.#client.callTool({ name, arguments: args });
    if (result.isError) {
      const text = (result.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join(" ");
      throw new Error(`${name}: ${text || "failed"}`);
    }
    return result.structuredContent as T;
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}
