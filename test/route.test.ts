import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAgents, type AgentSpec } from "../src/work/agent.ts";
import { classifyFailure, cooldownUntil, defaultCooldownMs, explain, pick, worthWaiting, type RouteQuery } from "../src/work/route.ts";

const agents = resolveAgents([{ name: "cc", extends: "claude" }, { name: "ccds", extends: "claude", cmd: "ccds", vendor: "deepseek", cap: 1, tiers: { scout: [] } }]);
const now = Date.parse("2026-11-14T10:00:00");

const query = (overrides: Partial<RouteQuery>): RouteQuery => ({
  candidates: ["claude", "cc", "codex"],
  agents,
  mode: "read",
  tier: "core",
  installed: () => true,
  busy: new Map(),
  cooling: new Map(),
  now,
  ...overrides,
});
const chosen = (overrides: Partial<RouteQuery>) => pick(query(overrides)).agent?.name;

test("the first candidate that passes takes the run", () => {
  assert.equal(chosen({}), "claude");
  assert.equal(chosen({ candidates: ["codex", "claude"] }), "codex", "the order is the owner's");
});

test("a full pool, a cooling pool and a missing CLI are passed over", () => {
  assert.equal(chosen({ busy: new Map([["claude", 2]]) }), "cc", "claude takes two at once");
  assert.equal(chosen({ busy: new Map([["claude", 1]]) }), "claude");
  assert.equal(chosen({ cooling: new Map([["claude", now + 60_000]]) }), "cc", "the second account covers the first");
  assert.equal(chosen({ cooling: new Map([["claude", now - 1]]) }), "claude", "a cooldown that ended does not count");
  assert.equal(chosen({ installed: (spec: AgentSpec) => spec.name !== "claude" }), "cc");
});

test("the previous backend goes first while it can; then the lane's order", () => {
  assert.equal(chosen({ candidates: ["codex", "claude", "cc", "codex"] }), "codex", "sticky is just the head of the list");
  assert.equal(chosen({ candidates: ["codex", "claude", "cc"], cooling: new Map([["codex", now + 1]]) }), "claude");
});

test("a tier the backend lacks, a write it cannot do and a backend already tried are out for good", () => {
  assert.equal(chosen({ candidates: ["ccds", "claude"], tier: "core" }), "claude", "ccds only has scout");
  assert.equal(chosen({ candidates: ["ccds", "claude"], tier: "scout" }), "ccds");
  assert.equal(chosen({ tried: ["claude", "cc"] }), "codex");
  const readOnly: AgentSpec = { name: "ro", cmd: "ro", read: ["{{prompt}}"] };
  assert.equal(pick(query({ candidates: ["ro"], agents: [readOnly], mode: "write", tier: undefined })).agent, undefined);
  assert.equal(chosen({ tier: undefined }), "claude", "no tier asked: any backend, on its default model");
});

test("a review avoids the vendor that wrote the code", () => {
  assert.equal(chosen({ avoidVendor: "anthropic" }), "codex", "cc is the same vendor as claude");
});

test("no route: wait while something may free up, give up when nothing can", () => {
  const full = pick(query({ candidates: ["claude", "ghost"], busy: new Map([["claude", 2]]) }));
  assert.equal(full.agent, undefined);
  assert.equal(worthWaiting(full), true);
  assert.equal(explain(full.skipped), "claude 满了、ghost 不在配置里");
  const dead = pick(query({ candidates: ["claude"], tried: ["claude"] }));
  assert.equal(worthWaiting(dead), false);
  assert.match(explain(pick(query({ cooling: new Map([["claude", now + 40 * 60_000]]) })).skipped), /^claude 冷却到 10:40$/);
});

test("failures are sorted by what to do about them", () => {
  const spec = { quotaPattern: "weekly cap" };
  assert.equal(classifyFailure("Claude usage limit reached. Your limit will reset at 3pm", spec), "quota");
  assert.equal(classifyFailure("HTTP 429 Too Many Requests", spec), "quota");
  assert.equal(classifyFailure("you hit the Weekly Cap", spec), "quota", "a backend's own wording");
  assert.equal(classifyFailure("Failed to authenticate. API Error: 403", spec), "auth");
  assert.equal(classifyFailure("Error: socket hang up", spec), "transient");
  assert.equal(classifyFailure("API Error: 529 overloaded", spec), "transient");
  assert.equal(classifyFailure("找不到 ImageCache.swift", spec), "task");
  assert.equal(classifyFailure("claude: Command failed (killed)", spec), "task", "a timeout is the task's problem");
});

test("the cooldown is the reset the CLI names, else half an hour", () => {
  assert.equal(cooldownUntil("try again in 20 minutes", now), now + 20 * 60_000);
  assert.equal(cooldownUntil("retry in 2 hours", now), now + 2 * 60 * 60_000);
  assert.equal(cooldownUntil("limit will reset at 3pm", now), Date.parse("2026-11-14T15:00:00"));
  assert.equal(cooldownUntil("resets 9:30am", now), Date.parse("2026-11-15T09:30:00"), "already past today: tomorrow");
  assert.equal(cooldownUntil("usage limit reached", now), now + defaultCooldownMs);
});
