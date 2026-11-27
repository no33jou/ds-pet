import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { available, execRun, expand, extractCost, extractOutput, extractSession, poolOf, presets, resolveAgents, runAgent, type AgentSpec, type RunCmd } from "../src/work/agent.ts";

test("prompt templating fills every {{prompt}} and leaves other args alone", () => {
  assert.deepEqual(expand(presets.claude!, "修一下闪退"), [
    "-p",
    "修一下闪退",
    "--permission-mode",
    "plan",
    "--output-format",
    "json",
  ]);
  const custom: AgentSpec = { name: "x", cmd: "x", args: ["{{prompt}}", "--cwd", "/tmp", "{{prompt}}"] };
  assert.deepEqual(expand(custom, "hi"), ["hi", "--cwd", "/tmp", "hi"]);
  assert.deepEqual(expand({ name: "y", cmd: "y" }, "hi"), ["hi"], "a spec without args just gets the prompt");
});

test("the agy preset speaks agy's dialect", () => {
  // `agy --permission-mode` is not a flag; it prints usage instead of running, so the preset
  // has to say `--mode plan`.
  assert.deepEqual(expand(presets.agy!, "看看"), ["-p", "看看", "--mode", "plan", "--output-format", "json"]);
});

test("output extraction understands result, response, text, plain and error shapes", () => {
  assert.equal(extractOutput('{"result":" 在的 "}'), "在的");
  // agy wraps its answer in `response`; the raw JSON was briefly being posted as the reply.
  assert.equal(extractOutput('{"status":"SUCCESS","response":"在的","duration_seconds":12.4}'), "在的");
  assert.equal(extractOutput('{"text":"ok"}'), "ok");
  assert.equal(extractOutput('{"error":"403"}'), "403");
  assert.equal(extractOutput("  just text\n"), "just text");
  assert.equal(extractOutput("   "), "");
});

test("the agent is spawned in the requested cwd", async () => {
  // Without forwarding it, every run happened in the bot's own directory while the log
  // claimed otherwise — `claude` even answered that it was in ds-pet.
  const seen: { command: string; cwd: string }[] = [];
  await runAgent(presets.claude!, "看看", "/Users/someone/project", async (command, _args, _timeout, cwd) => {
    seen.push({ command, cwd });
    return { stdout: JSON.stringify({ result: "ok" }), stderr: "" };
  });
  assert.deepEqual(seen, [{ command: "claude", cwd: "/Users/someone/project" }]);
});

test("a successful run reports output, seconds and the command it used", async () => {
  const run: RunCmd = async () => ({ stdout: "", stderr: "" });
  const result = await runAgent(presets.claude!, "你好", "/tmp", async () => ({
    stdout: JSON.stringify({ result: "在的" }),
    stderr: "",
  }));
  assert.equal(result.ok, true);
  assert.equal(result.output, "在的");
  assert.match(result.command, /^claude -p 你好/);
  assert.equal((await runAgent(presets.claude!, "x", "/tmp", run)).output, "");
});

test("a failing CLI comes back as ok:false with its stdout, never as a throw", async () => {
  const run: RunCmd = async () => {
    throw Object.assign(new Error("exit 1"), { stdout: JSON.stringify({ result: "Failed to authenticate. API Error: 403" }) });
  };
  const result = await runAgent(presets.claude!, "你好", "/tmp", run);
  assert.equal(result.ok, false);
  assert.match(result.output, /403/);
});

test("a real process round-trips through runAgent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-pet-agent-"));
  const script = join(dir, "fake-claude");
  writeFileSync(script, '#!/bin/sh\necho \'{"result":"pong"}\'\n');
  chmodSync(script, 0o755);

  const spec: AgentSpec = { name: "fake", cmd: script, args: ["-p", "{{prompt}}"] };
  const result = await runAgent(spec, "ping", dir);
  assert.equal(result.ok, true);
  assert.equal(result.output, "pong");
  assert.equal(await available(spec), true);
});

test("a missing CLI is reported as unavailable instead of exploding", async () => {
  assert.equal(await available({ name: "nope", cmd: "definitely-not-a-real-cli-xyz" }), false);
  const result = await runAgent({ name: "nope", cmd: "definitely-not-a-real-cli-xyz" }, "hi", "/tmp");
  assert.equal(result.ok, false);
  assert.ok(result.output.length > 0);
  assert.ok(execRun);
});

test("a session id switches to the resume template; CLIs without one ignore it", () => {
  assert.deepEqual(expand(presets.claude!, "改一下", { session: "abc-123" }), [
    "-p",
    "改一下",
    "--permission-mode",
    "plan",
    "--output-format",
    "json",
    "--resume",
    "abc-123",
  ]);
  assert.deepEqual(expand(presets.agy!, "改一下", { session: "abc-123" }), expand(presets.agy!, "改一下"), "agy has no resume");
  const legacy: AgentSpec = { name: "old", cmd: "old", args: ["{{prompt}}"], resumeArgs: ["--continue", "{{session}}", "{{prompt}}"] };
  assert.deepEqual(expand(legacy, "改", { session: "s9" }), ["--continue", "s9", "改"], "a whole legacy resume template still works");
  assert.equal(extractSession('{"result":"ok","session_id":"3eb0"}'), "3eb0");
  assert.equal(extractSession("plain text"), undefined);
});

test("runAgent reports the session the CLI answered in", async () => {
  const result = await runAgent(presets.claude!, "x", "/tmp", async () => ({
    stdout: JSON.stringify({ result: "ok", session_id: "s-1" }),
    stderr: "",
  }));
  assert.equal(result.session, "s-1");
});

test("a tier expands to its own arguments, and the mode picks the template", () => {
  assert.deepEqual(expand(presets.claude!, "看", { tier: "scout" }), ["-p", "看", "--permission-mode", "plan", "--model", "sonnet", "--output-format", "json"]);
  assert.deepEqual(expand(presets.claude!, "改", { tier: "core", mode: "write" }).slice(2, 6), ["--permission-mode", "acceptEdits", "--model", "opus"]);
  assert.deepEqual(expand(presets.codex!, "看", { tier: "core" }), ["exec", "-s", "read-only", "看"], "codex reads in its read-only sandbox, on its own model");
  assert.deepEqual(expand(presets.claude!, "看", { tier: "nope" }).includes("--model"), false, "an unknown tier adds nothing");
  assert.throws(() => expand({ name: "ro", cmd: "ro", read: ["{{prompt}}"] }, "改", { mode: "write" }), /没有 write 模板/);
});

test("extends reuses a backend; the pool is never inherited", () => {
  const agents = resolveAgents([
    { name: "cc", extends: "claude", env: { CLAUDE_CONFIG_DIR: "~/.claude-accounts/default" } },
    { name: "ccds", extends: "cc", cmd: "ccds", vendor: "deepseek", tiers: { scout: [] } },
  ]);
  const cc = agents.find((agent) => agent.name === "cc")!;
  assert.equal(cc.cmd, "claude");
  assert.deepEqual(cc.read, presets.claude!.read);
  assert.equal(poolOf(cc), "cc", "a second account has its own quota");
  assert.equal(poolOf(agents.find((agent) => agent.name === "claude")!), "claude", "presets not replaced are still there");
  const ccds = agents.find((agent) => agent.name === "ccds")!;
  assert.deepEqual([ccds.cmd, ccds.vendor, poolOf(ccds), ccds.env?.CLAUDE_CONFIG_DIR], ["ccds", "deepseek", "ccds", "~/.claude-accounts/default"]);
  assert.deepEqual(ccds.tiers, { scout: [] }, "own fields replace the parent's");
  assert.throws(() => resolveAgents([{ name: "x", extends: "ghost" }]), /ghost 不存在/);
  assert.throws(() => resolveAgents([{ name: "a", extends: "b" }, { name: "b", extends: "a" }]), /绕成圈/);
  assert.throws(() => resolveAgents([{ name: "bare" }]), /没写 cmd/);
});

test("env reaches the process, with ~ expanded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-pet-agent-"));
  const script = join(dir, "show-env");
  writeFileSync(script, '#!/bin/sh\necho "$CLAUDE_CONFIG_DIR"\n');
  chmodSync(script, 0o755);
  const result = await runAgent({ name: "cc", cmd: script, read: ["{{prompt}}"], env: { CLAUDE_CONFIG_DIR: "~/.claude-accounts/default" } }, "x", dir);
  assert.match(result.output, /^\/.+\/\.claude-accounts\/default$/);
});

test("the cost is read when the CLI reports one", () => {
  assert.equal(extractCost('{"result":"ok","total_cost_usd":0.42}'), 0.42);
  assert.equal(extractCost('{"result":"ok"}'), undefined);
  assert.equal(extractCost("plain"), undefined);
});
