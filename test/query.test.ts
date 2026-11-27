import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type OpenAI from "openai";
import { publicAddress, queryTools, runQuery } from "../src/brain/query.ts";
import { deepSeek } from "../src/brain/deepseek.ts";
import { chatTools } from "../src/brain/tools.ts";
import { testConfig } from "./helpers.ts";

test("local queries read/search source and reject escapes, secrets and symlinks outside the root", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pet-query-"));
  try {
    const root = join(dir, "repo");
    await mkdir(root);
    await writeFile(join(root, "App.swift"), "import SwiftUI\nstruct Login {}\n");
    await writeFile(join(root, ".env"), "SECRET=hidden");
    await writeFile(join(dir, "outside.swift"), "private data");
    await symlink(join(dir, "outside.swift"), join(root, "link.swift"));
    const config = { roots: [{ name: "ios", path: root }] };
    const query = (args: object) => runQuery(config, "local_query", JSON.stringify({ root: "ios", ...args }));
    assert.match(await query({ action: "list" }), /App.swift/);
    assert.doesNotMatch(await query({ action: "list" }), /link.swift|\.env/);
    assert.match(await query({ action: "search", query: "Login" }), /App.swift:2: struct Login/);
    assert.match(await query({ action: "read", path: "App.swift", startLine: 2 }), /2: struct Login/);
    for (const path of ["../outside.swift", join(dir, "outside.swift"), "link.swift", ".env"]) assert.match(await query({ action: "read", path }), /查询失败/);
    assert.match(await query({ action: "read", path: "App.swift", startLine: -1 }), /查询失败/);
    assert.match(await query({ root: "other", action: "list" }), /未授权/);
    assert.match(await runQuery(config, "web_fetch", '{"url":"https://example.com"}'), /工具未开放/);
    assert.match(await runQuery(config, "local_query", "null"), /查询失败/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("network queries reject internal addresses and non-HTTPS URLs before connecting", async () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "::1", "::ffff:127.0.0.1"]) assert.equal(publicAddress(address), false);
  assert.equal(publicAddress("8.8.8.8"), true);
  const client = { baseURL: "https://api.deepseek.com", post: async () => { throw new Error("must not connect"); } } as unknown as OpenAI;
  for (const url of ["file:///etc/passwd", "http://example.com", "https://127.1", "https://[::1]", "https://user:pass@example.com", "https://example.com:8443"]) assert.match(await runQuery({ web: true }, "web_fetch", JSON.stringify({ url }), client), /查询失败：(仅支持|不允许)/);
  assert.equal(queryTools({}).length, 0);
});

test("model returns tool results to DeepSeek, preserves provider fields, and bounds repeated calls", async () => {
  const config = testConfig();
  config.query = { roots: [{ name: "ios", path: "/unused" }] };
  const requests: any[] = [];
  const tool = { role: "assistant", content: null, reasoning_content: "reasoning", tool_calls: [{ id: "call-1", type: "function", function: { name: "local_query", arguments: '{"root":"denied","action":"list"}' } }] };
  let repeat = false;
  const client = { chat: { completions: { create: async (request: any) => {
    requests.push(structuredClone(request));
    return { choices: [{ message: repeat || requests.length === 1 ? tool : { role: "assistant", content: "done" } }] };
  } } } } as unknown as OpenAI;
  const model = deepSeek(config, client);
  const { tools } = chatTools(config, { ownerDm: true, team: true, proactive: false });
  assert.equal(await model.complete([{ role: "user", content: "查代码" }], { tools }), "done");
  assert.match(requests[1].messages.at(-1).content, /未授权/);
  assert.equal(requests[1].messages.at(-2).reasoning_content, "reasoning");
  requests.length = 0;
  repeat = true;
  assert.match(await model.complete([], { tools }), /上限/);
  assert.equal(requests.length, 7);
  assert.equal(requests.at(-1).tool_choice, "none");
  requests.length = 0;
  assert.equal(await model.complete([]), "", "a tool call nobody offered a tool for is not a query limit");
  assert.equal(requests[0].tools, undefined);
  assert.equal(requests.length, 1);
});


test("web tools use DeepSeek Search / Fetch with the existing authenticated client", async () => {
  const calls: { path: string; options: any }[] = [];
  const client = { baseURL: "https://api.deepseek.com/v1", post: async (path: string, options: any) => {
    calls.push({ path, options });
    return { results: [{ title: "Swift", url: "https://www.swift.org", summary: "Official docs" }] };
  } } as unknown as OpenAI;
  const result = await runQuery({ web: true }, "web_search", '{"query":"Swift docs"}', client);
  assert.equal(result, "1. Swift\nhttps://www.swift.org\nOfficial docs", "hits are rendered, not dumped as JSON that the cap cuts mid-object");
  assert.equal(calls[0]?.path, "https://api.deepseek.com/v1/tools/search");
  assert.deepEqual(calls[0]?.options.body, { query: "Swift docs", count: 5 });
  await runQuery({ web: true }, "web_fetch", '{"url":"https://www.swift.org/documentation/"}', client);
  assert.equal(calls[1]?.path, "https://api.deepseek.com/v1/tools/fetch");
  assert.deepEqual(calls[1]?.options.body, { url: "https://www.swift.org/documentation/" });
  assert.match(await runQuery({ web: true }, "web_search", JSON.stringify({ query: "字".repeat(129) }), client), /128/);
  await runQuery({ web: false }, "web_search", '{"query":"Swift"}', client);
  assert.equal(calls.length, 2);
});

test("web-only turns cannot call local_query even if the model forges a call", async () => {
  const config = testConfig();
  config.query = { web: true, roots: [{ name: "repo", path: process.cwd() }] };
  const requests: any[] = [];
  const client = { chat: { completions: { create: async (request: any) => {
    requests.push(structuredClone(request));
    return { choices: [{ message: requests.length === 1
      ? { role: "assistant", content: null, tool_calls: [{ id: "local", type: "function", function: { name: "local_query", arguments: '{"root":"repo","action":"read","path":"package.json"}' } }] }
      : { role: "assistant", content: "done" } }] };
  } } } } as unknown as OpenAI;
  const web = { baseURL: "https://api.deepseek.com", post: async () => ({}) } as unknown as OpenAI;
  const scope = { ownerDm: false, team: false, proactive: false };
  await deepSeek(config, client).complete([], { tools: chatTools(config, scope, { web }).tools });
  assert.deepEqual(requests[0].tools.map((tool: any) => tool.function.name), ["web_fetch", "web_search"]);
  assert.match(requests[1].messages.at(-1).content, /工具未开放/);
  assert.deepEqual(
    chatTools(config, { ownerDm: true, team: true, proactive: true }, { web }).tools.map((tool) => tool.spec.function.name),
    ["web_fetch", "web_search"],
    "a turn nobody asked for still reads the public web, but never local code, even in the owner DM",
  );
  assert.equal(chatTools(config, scope).tools.length, 0, "no client to post through, no web tools");
  config.query.web = false;
  requests.length = 0;
  await deepSeek(config, client).complete([], { tools: chatTools(config, scope, { web }).tools });
  assert.equal(requests[0].tools, undefined);
});

test("pictures go to the model as image parts on user turns only", async () => {
  const requests: any[] = [];
  const client = { chat: { completions: { create: async (request: any) => (requests.push(request), { choices: [{ message: { role: "assistant", content: "ok" } }] }) } } } as unknown as OpenAI;
  await deepSeek(testConfig(), client).complete([
    { role: "system", content: "s" },
    { role: "assistant", content: "a", images: ["data:image/png;base64,AA=="] },
    { role: "user", content: "看图", images: ["data:image/png;base64,AA=="] },
  ]);
  assert.deepEqual(requests[0].messages, [
    { role: "system", content: "s" },
    { role: "assistant", content: "a" },
    { role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] },
  ]);
});

test("lark_query is offered where the team's board may be read, and nowhere else", () => {
  const config = testConfig();
  const board = { tool: { spec: { type: "function" as const, function: { name: "lark_query" } }, run: async () => "" }, line: "- 查飞书表格" };
  const names = (scope: { ownerDm: boolean; team: boolean; proactive: boolean }) => chatTools(config, scope, { board }).tools.map((tool) => tool.spec.function.name);
  assert.deepEqual(names({ ownerDm: false, team: true, proactive: false }), ["lark_query"]);
  assert.deepEqual(names({ ownerDm: false, team: false, proactive: false }), [], "a stranger's DM");
  assert.deepEqual(names({ ownerDm: true, team: true, proactive: true }), [], "nobody asked");
  assert.match(chatTools(config, { ownerDm: true, team: true, proactive: false }, { board }).lines.join("\n"), /查飞书表格/);
});

test("search falls back to scanning when ripgrep is not on PATH", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pet-query-fallback-"));
  try {
    const root = join(dir, "repo");
    await mkdir(root);
    await writeFile(join(root, "App.swift"), "import SwiftUI\nstruct Login {}\n");
    const config = { roots: [{ name: "ios", path: root }] };
    const saved = process.env.PATH;
    try {
      process.env.PATH = "";
      assert.match(await runQuery(config, "local_query", JSON.stringify({ root: "ios", action: "search", query: "Login" })), /App\.swift:2: struct Login/);
    } finally {
      process.env.PATH = saved;
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
