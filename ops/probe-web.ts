/**
 * Do DeepSeek's standalone tool APIs answer with this key? Runs the same code the chat tools run
 * (`runQuery`) for one search and one fetch, and optionally sends one file to the OCR API.
 * Each successful call is billed (search / fetch ¥5 per 1000, OCR ¥1.5 per 1000 pages). Touches nothing else.
 *
 * usage: node ops/probe-web.ts [--query "Swift concurrency"] [--url https://example.com] [--ocr file.png|pdf]
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import OpenAI from "openai";
import { resolveApiKey } from "../src/brain/deepseek.ts";
import { runQuery } from "../src/brain/query.ts";
import { loadConfig } from "../src/config.ts";

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };
const config = loadConfig(undefined, { requireOwner: false });
const apiKey = resolveApiKey(config);
const client = new OpenAI({ apiKey, baseURL: config.deepseek.baseURL });
const origin = new URL(config.deepseek.baseURL).origin;

async function timed(label: string, run: () => Promise<string>) {
  const started = Date.now();
  const result = await run().catch((error) => `抛错：${error instanceof Error ? error.message : String(error)}`);
  console.log(`\n=== ${label} · ${((Date.now() - started) / 1000).toFixed(1)}s · ${result.length} 字\n${result.slice(0, 1500)}`);
}

await timed("web_search", () => runQuery({ web: true }, "web_search", JSON.stringify({ query: arg("--query") ?? "Swift concurrency documentation" }), client));
await timed("web_fetch", () => runQuery({ web: true }, "web_fetch", JSON.stringify({ url: arg("--url") ?? "https://example.com" }), client));

const file = arg("--ocr");
if (file) {
  await timed(`ocr ${basename(file)}`, async () => {
    const form = new FormData();
    form.set("purpose", "text_recognition");
    form.set("file", new Blob([readFileSync(file)]), basename(file));
    const response = await fetch(`${origin}/v1/tools/ocr`, { method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(180_000) });
    return `HTTP ${response.status}\n${(await response.text()).trim()}`;
  });
}
