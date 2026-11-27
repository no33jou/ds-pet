import { execFileSync } from "node:child_process";
import OpenAI from "openai";
import type { Config } from "../config.ts";
import { logger } from "../log.ts";

const log = logger("model");

/** `images` (data: or https URLs) ride on a `user` turn only: the API rejects pictures in assistant messages. */
export type ChatMessage = { role: "system" | "user" | "assistant"; content: string; images?: string[] };

function wire({ role, content, images }: ChatMessage): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  if (role !== "user" || !images?.length) return { role, content };
  return { role, content: [{ type: "text", text: content }, ...images.map((url) => ({ type: "image_url" as const, image_url: { url } }))] };
}

/**
 * `read`: no side effect, so one round of read calls can run at the same time (a search and a
 * fetch do not wait on each other). Anything else — writing a record, sending a card — runs in
 * the order the model asked for it, because those calls depend on each other.
 */
export type ToolRisk = "read" | "write";

/**
 * Something the model may call mid-reply. `run` gets the raw JSON arguments and never throws:
 * a failure is text the model reads. Which turn gets which tools is decided in brain/tools.ts.
 */
export type Tool = { spec: OpenAI.Chat.Completions.ChatCompletionFunctionTool; risk?: ToolRisk; run(args: string): Promise<string> };

/** What one tool call did, for the caller to keep (chat turns write it to `tool_calls`). */
export type ToolCallRecord = { tool: string; args: string; result: string; ok: boolean; ms: number };

/** The single place ds-pet talks to a model. Tests and dry runs substitute their own. */
export type Model = {
  complete(messages: ChatMessage[], options?: { temperature?: number; tools?: Tool[]; tag?: string; onToolCall?: (record: ToolCallRecord) => void }): Promise<string>;
  /** `tag` names the call site in the usage line (`learn`, `secretary`, …); defaults to `json`. */
  completeJSON<T>(messages: ChatMessage[], options?: { tag?: string }): Promise<T>;
};

/**
 * DEEPSEEK_API_KEY, else the macOS keychain item `service` (default `config.deepseek.keychainService`).
 * Never a config file. Another service (a vision provider's) skips the env var, which is DeepSeek's.
 */
export function resolveApiKey(config: Config, service = config.deepseek.keychainService): string {
  const fromEnv = process.env.DEEPSEEK_API_KEY;
  if (fromEnv && service === config.deepseek.keychainService) return fromEnv;
  try {
    return execFileSync("security", ["find-generic-password", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error(
      [
        service === config.deepseek.keychainService
          ? "没有 DeepSeek key，两种放法（key 在 https://platform.deepseek.com/api_keys 生成）："
          : `钥匙串里没有 ${service} 这一项（vision 用的 key）：`,
        "  1) 环境变量：export DEEPSEEK_API_KEY=sk-...",
        `  2) 钥匙串（推荐；-w 后面不写值，会提示你输入，不进 shell 历史）：`,
        `     security add-generic-password -s ${service} -a ds-pet -w`,
      ].join("\n"),
    );
  }
}

/** Chat rounds a reply may spend on tools, and tool calls honoured per round. */
const maxRounds = 6;
const maxCallsPerRound = 4;
/** Tool text one reply may add to its context; a page here, a page there, and 24 calls would not fit the window. */
const maxToolChars = 80_000;
/** A stuck request fails here instead of answering a quarter of an hour late (the SDK default is 10 minutes, twice retried). */
const request = { timeout: 60_000, maxRetries: 1 };

/** Billed input is `prompt`, split by the provider's prefix cache; absent fields read as 0. */
type Usage = { prompt: number; completion: number; cacheHit: number; cacheMiss: number };

function addUsage(total: Usage, usage: unknown) {
  const fields = usage as Record<string, number | undefined> | null | undefined;
  total.prompt += fields?.prompt_tokens ?? 0;
  total.completion += fields?.completion_tokens ?? 0;
  // DeepSeek reports the split both on the usage object and under prompt_tokens_details.
  const details = fields?.prompt_tokens_details as Record<string, number | undefined> | undefined;
  total.cacheHit += fields?.prompt_cache_hit_tokens ?? details?.cached_tokens ?? 0;
  total.cacheMiss += fields?.prompt_cache_miss_tokens ?? 0;
}

export function deepSeek(config: Config, client = new OpenAI({ apiKey: resolveApiKey(config), baseURL: config.deepseek.baseURL })): Model {
  const model = config.deepseek.model;
  return {
    async complete(messages, options) {
      const tag = options?.tag ?? "chat";
      const tools = options?.tools ?? [];
      const turns = messages.map(wire);
      const startedAt = Date.now();
      const usage: Usage = { prompt: 0, completion: 0, cacheHit: 0, cacheMiss: 0 };
      /** Chars of tool output this reply may still add; a runaway loop must not overflow the window. */
      const budget = { left: maxToolChars };
      let rounds = 0;
      let calls = 0;
      const done = (text: string) => {
        log.info("model turn", {
          tag,
          rounds,
          toolCalls: calls,
          prompt: usage.prompt,
          completion: usage.completion,
          cacheHit: usage.cacheHit,
          cacheMiss: usage.cacheMiss,
          ms: Date.now() - startedAt,
        });
        return text;
      };
      for (let round = 0; ; round++) {
        const last = round === maxRounds;
        const response = await client.chat.completions.create({
          model,
          messages: turns,
          temperature: options?.temperature ?? 1.0,
          ...(tools.length ? { tools: tools.map((tool) => tool.spec), tool_choice: last ? "none" as const : "auto" as const } : {}),
        }, request);
        rounds++;
        addUsage(usage, response.usage);
        const message = response.choices[0]?.message;
        // A call nobody offered a tool for is not a query: whatever words came with it are the answer.
        if (!message?.tool_calls?.length || !tools.length) return done(message?.content?.trim() ?? "");
        if (last) return done("查询次数已到上限，请缩小范围后再查。");
        // Preserve provider fields such as reasoning_content when continuing a tool turn.
        turns.push(message);
        const asked = message.tool_calls ?? [];
        calls += asked.length;
        turns.push(...(await runToolCalls(asked, tools, tag, budget, options?.onToolCall)));
      }
    },
    async completeJSON<T>(messages: ChatMessage[], options?: { tag?: string }): Promise<T> {
      const tag = options?.tag ?? "json";
      const startedAt = Date.now();
      const response = await client.chat.completions.create({
        model,
        messages: messages.map(wire),
        temperature: 0,
        response_format: { type: "json_object" },
      }, request);
      const usage: Usage = { prompt: 0, completion: 0, cacheHit: 0, cacheMiss: 0 };
      addUsage(usage, response.usage);
      log.info("model turn", { tag, rounds: 1, toolCalls: 0, ...usage, ms: Date.now() - startedAt });
      return JSON.parse(response.choices[0]?.message.content ?? "{}") as T;
    },
  };
}

/**
 * One round's calls, in ask order. A round made only of `read` tools runs together (they cannot
 * depend on each other); mixing in a write keeps the whole round sequential, because 「先查再改」
 * is one round's worth of intent and the order is the intent.
 */
async function runToolCalls(
  calls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[],
  tools: Tool[],
  tag: string,
  budget: { left: number },
  onToolCall?: (record: ToolCallRecord) => void,
): Promise<OpenAI.Chat.Completions.ChatCompletionToolMessageParam[]> {
  const byName = new Map(tools.map((tool) => [tool.spec.function.name, tool]));
  const run = async (call: (typeof calls)[number], index: number): Promise<string> => {
    if (call.type !== "function") return "工具未开放";
    const tool = byName.get(call.function.name);
    if (!tool) return "工具未开放";
    if (index >= maxCallsPerRound) return `本轮工具调用超过 ${maxCallsPerRound} 次，没有再执行`;
    const startedAt = Date.now();
    const notify = (content: string, ok: boolean) => {
      try {
        onToolCall?.({ tool: call.function.name, args: call.function.arguments, result: content, ok, ms: Date.now() - startedAt });
      } catch (error) {
        log.warn("tool call not recorded", { tag, tool: call.function.name, error: String(error) });
      }
    };
    try {
      const content = clipToolOutput(await tool.run(call.function.arguments), budget);
      log.debug("tool call", { tag, tool: call.function.name, ms: Date.now() - startedAt, chars: content.length });
      notify(content, true);
      return content;
    } catch (error) {
      // Tools are documented never to throw; a broken one still owes the model a sentence.
      log.warn("tool failed", { tag, tool: call.function.name, ms: Date.now() - startedAt, error: String(error) });
      const content = `工具失败：${error instanceof Error ? error.message : String(error)}`;
      notify(content, false);
      return content;
    }
  };
  const parallel = calls.length > 1 && calls.every((call) => call.type === "function" && byName.get(call.function.name)?.risk === "read");
  const contents: string[] = [];
  if (parallel) contents.push(...(await Promise.all(calls.map(run))));
  else for (const [index, call] of calls.entries()) contents.push(await run(call, index));
  return calls.flatMap((call, index) => (call.type === "function" ? [{ role: "tool" as const, tool_call_id: call.id, content: contents[index]! }] : []));
}

/**
 * Keeps one reply's tool output inside `maxToolChars`: each result still gets a thousand chars to
 * say what it found, so later calls are not silently emptied, but the window cannot be flooded.
 */
function clipToolOutput(content: string, budget: { left: number }): string {
  const allowance = Math.max(1_000, budget.left);
  const clipped = content.length > allowance ? `${content.slice(0, allowance)}\n（本轮工具结果已到 ${maxToolChars} 字上限，后面的截断了）` : content;
  budget.left -= clipped.length;
  return clipped;
}
