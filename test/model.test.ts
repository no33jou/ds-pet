import assert from "node:assert/strict";
import { test } from "node:test";
import type OpenAI from "openai";
import type { Config } from "../src/config.ts";
import { deepSeek, type Tool } from "../src/brain/deepseek.ts";

/** A Config with only what `deepSeek` reads; the client is substituted, so no keychain is touched. */
const config = { deepseek: { model: "fake-model", baseURL: "https://example.invalid" } } as unknown as Config;

type Call = { id: string; name: string; arguments: string };
type Reply = { content?: string | null; calls?: Call[] };
type Request = { messages: { role: string; content: string }[] };

/** A client that answers `replies` in order, one per round, and keeps the request each round sent. */
function fakeClient(replies: Reply[]) {
  const requests: Request[] = [];
  let index = 0;
  const create = async (body: Request) => {
    requests.push(body);
    const reply = replies[index++];
    if (!reply) throw new Error("unexpected extra round");
    return {
      choices: [{
        message: {
          role: "assistant",
          content: reply.content ?? null,
          ...(reply.calls?.length
            ? { tool_calls: reply.calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) }
            : {}),
        },
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
  };
  return { client: { chat: { completions: { create } } } as unknown as OpenAI, requests };
}

const tool = (name: string, risk: "read" | "write", run: () => Promise<string>): Tool => ({
  spec: { type: "function", function: { name, description: "", parameters: { type: "object", properties: {} } } },
  risk,
  run,
});

const user = [{ role: "user" as const, content: "查一下" }];

test("a round of read-only calls runs in parallel", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const started: string[] = [];
  const read = (name: string) => tool(name, "read", async () => {
    started.push(name);
    await gate;
    return `${name} 的结果`;
  });
  const { client, requests } = fakeClient([{ calls: [{ id: "1", name: "a", arguments: "{}" }, { id: "2", name: "b", arguments: "{}" }] }, { content: "答" }]);
  const model = deepSeek(config, client);
  const pending = model.complete(user, { tools: [read("a"), read("b")] });
  // Both tools must have started before either is allowed to finish.
  for (let i = 0; i < 100 && started.length < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started.sort(), ["a", "b"]);
  release();
  assert.equal(await pending, "答");
  assert.equal(requests.length, 2);
});

test("a round with a write in it runs in the order the model asked", async () => {
  const order: string[] = [];
  const write = (name: string) => tool(name, "write", async () => {
    order.push(`start:${name}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(`end:${name}`);
    return name;
  });
  const { client } = fakeClient([{ calls: [{ id: "1", name: "w1", arguments: "{}" }, { id: "2", name: "w2", arguments: "{}" }] }, { content: "好了" }]);
  const model = deepSeek(config, client);
  assert.equal(await model.complete(user, { tools: [write("w1"), write("w2")] }), "好了");
  assert.deepEqual(order, ["start:w1", "end:w1", "start:w2", "end:w2"]);
});

test("a throwing tool and an unknown tool answer in text instead of ending the turn", async () => {
  const boom = tool("boom", "read", async () => { throw new Error("坏了"); });
  const { client, requests } = fakeClient([{ calls: [{ id: "1", name: "boom", arguments: "{}" }, { id: "2", name: "ghost", arguments: "{}" }] }, { content: "收到" }]);
  const model = deepSeek(config, client);
  assert.equal(await model.complete(user, { tools: [boom] }), "收到");
  const results = requests.at(-1)!.messages.filter((message) => message.role === "tool").map((message) => message.content);
  assert.match(results[0]!, /工具失败：坏了/);
  assert.equal(results[1], "工具未开放");
});

test("the fifth call in a round is not executed", async () => {
  let ran = 0;
  const read = tool("read", "read", async () => { ran++; return "ok"; });
  const calls = [1, 2, 3, 4, 5].map((n) => ({ id: String(n), name: "read", arguments: "{}" }));
  const { client, requests } = fakeClient([{ calls }, { content: "好" }]);
  const model = deepSeek(config, client);
  assert.equal(await model.complete(user, { tools: [read] }), "好");
  assert.equal(ran, 4);
  const results = requests.at(-1)!.messages.filter((message) => message.role === "tool").map((message) => message.content);
  assert.match(results[4]!, /超过 4 次/);
});

test("tool output for one reply is capped instead of flooding the window", async () => {
  const big = tool("big", "write", async () => "x".repeat(100_000));
  const { client, requests } = fakeClient([
    { calls: [{ id: "1", name: "big", arguments: "{}" }] },
    { calls: [{ id: "2", name: "big", arguments: "{}" }] },
    { content: "好" },
  ]);
  const model = deepSeek(config, client);
  assert.equal(await model.complete(user, { tools: [big] }), "好");
  const toolText = (round: number) => requests[round]!.messages.filter((message) => message.role === "tool").map((message) => message.content);
  assert.ok(toolText(1)[0]!.length < 81_000);
  assert.match(toolText(1)[0]!, /已到 80000 字上限/);
  assert.ok(toolText(2)[1]!.length < 1_100, "the second call still gets a thousand chars, not nothing");
});

test("every tool that actually ran is reported to the caller", async () => {
  const records: import("../src/brain/deepseek.ts").ToolCallRecord[] = [];
  const ok = tool("ok", "read", async () => "结果");
  const boom = tool("boom", "write", async () => { throw new Error("坏了"); });
  const { client } = fakeClient([{ calls: [{ id: "1", name: "ok", arguments: '{"x":1}' }, { id: "2", name: "boom", arguments: "{}" }, { id: "3", name: "ghost", arguments: "{}" }] }, { content: "好" }]);
  const model = deepSeek(config, client);
  assert.equal(await model.complete(user, { tools: [ok, boom], onToolCall: (record) => records.push(record) }), "好");
  assert.deepEqual(records.map((record) => [record.tool, record.ok]), [["ok", true], ["boom", false]], "an unknown tool never ran, so it is not a call");
  assert.equal(records[0]!.args, '{"x":1}');
  assert.match(records[0]!.result, /结果/);
  assert.match(records[1]!.result, /工具失败：坏了/);
  assert.ok(records.every((record) => record.ms >= 0));
});
