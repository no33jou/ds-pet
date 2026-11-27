import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "../src/config.ts";

/**
 * What the fish called and what came back, newest first:
 * `node ops/probe-tools.ts [chat] [limit]`, e.g. `node ops/probe-tools.ts dm:10001 20`.
 * Read-only; works while the bot is running (WAL).
 */
const args = process.argv.slice(2);
const limit = Number(args.find((arg) => /^\d+$/.test(arg)) ?? 20);
const chat = args.find((arg) => arg.startsWith("dm:") || arg.startsWith("group:"));

const db = new DatabaseSync(join(dataDir, "memory.db"), { readOnly: true });
if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'").get()) {
  console.log("这个库还没有 tool_calls 表：用新版本启动一次 bot 就会建（旧数据不受影响）。");
  db.close();
  process.exit(0);
}
const rows = (chat
  ? db.prepare("SELECT * FROM tool_calls WHERE chat = ? ORDER BY id DESC LIMIT ?").all(chat, limit)
  : db.prepare("SELECT * FROM tool_calls ORDER BY id DESC LIMIT ?").all(limit)) as Record<string, string | number | null>[];
db.close();

const flat = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 160);

if (rows.length === 0) console.log(chat ? `${chat} 还没有工具调用` : "还没有工具调用");
for (const row of rows) {
  const when = new Date(Number(row.at)).toLocaleString("zh-CN", { hour12: false });
  console.log(`${when} ${row.chat} #${row.id} ${row.tool}${row.ok === 1 ? "" : "（失败）"} ${row.ms}ms${row.message_id ? ` · ${row.message_id}` : ""}`);
  console.log(`  args   ${flat(row.args)}`);
  console.log(`  result ${flat(row.result)}`);
}
