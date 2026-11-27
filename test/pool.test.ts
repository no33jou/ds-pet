import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "../src/config.ts";
import { summaryKey } from "../src/memory/learner.ts";
import { Store } from "../src/memory/store.ts";
import type { RecordRef } from "../src/secretary/bitable.ts";
import { chatKey, type Chat } from "../src/sunny/inbound.ts";
import type { RunCmd } from "../src/work/agent.ts";
import { conclusionOf, parsePlanReply, parseWorkCommand } from "../src/work/commands.ts";
import { GithubWatch, prEvents, renderPrEvent, type FoundRecord, type PullRequest } from "../src/work/github.ts";
import { candidatesFor, normalizeWork, WorkSettings } from "../src/work/settings.ts";
import { pickWorkspace, WorkPool } from "../src/work/worker.ts";
import { groupId, inbound, ownerId, selfId, testConfig } from "./helpers.ts";

const everywhere = () => true;

function configFile(work: Config["work"]): string {
  const dir = mkdtempSync(join(tmpdir(), "ds-pet-settings-"));
  const path = join(dir, "ds-pet.json");
  writeFileSync(path, JSON.stringify({ owner: { sunnyUserId: "100" }, work }, null, 2));
  return path;
}

/** Rewrites the file and bumps its mtime, so the change is seen even within one millisecond. */
function edit(path: string, work: Config["work"]) {
  writeFileSync(path, JSON.stringify({ owner: { sunnyUserId: "100" }, work }, null, 2));
  const later = new Date(Date.now() + 5_000);
  utimesSync(path, later, later);
}

const twoRepos: Config["work"] = {
  enabled: true,
  default: "claude",
  maxConcurrent: 2,
  workspaces: [
    { name: "ios", cwd: "/repos/ios", platforms: ["ios", "mac"], aliases: ["iOS"] },
    { name: "android", cwd: "/repos/android", platforms: ["android"], agent: "codex" },
  ],
};

// MARK: settings

test("a legacy config with one cwd is one workspace named default", () => {
  const state = normalizeWork({ enabled: true, cwd: "/repos/ios" }, everywhere);
  assert.deepEqual(state.workspaces, [{ name: "default", cwd: "/repos/ios", platforms: [], aliases: [] }]);
  assert.equal(state.defaultAgent, "claude");
  assert.equal(state.maxConcurrent, 4);
  assert.equal(state.github, undefined, "no github block, no polling");
  assert.deepEqual(state.lanes.ask, { timeoutSec: 300, priority: 20, use: ["claude"] }, "no lanes section: every lane runs the default agent");
  assert.equal(state.lanes.heavy.tier, undefined, "and on its default model");
  assert.equal(normalizeWork(undefined, everywhere).enabled, false);
});

test("bad settings are rejected with a reason", () => {
  assert.throws(() => normalizeWork({ workspaces: [{ name: "x", cwd: "/nope" }] }, () => false), /目录不存在/);
  assert.throws(() => normalizeWork({ default: "ghost" }, everywhere), /ghost/);
  assert.throws(() => normalizeWork({ workspaces: [{ name: "a", cwd: "/a" }, { name: "a", cwd: "/b" }] }, everywhere), /重名/);
});

test("~ expands to the home directory", () => {
  const state = normalizeWork({ cwd: "~/Desktop/my-ios-app" }, everywhere);
  assert.ok(!state.workspaces[0]!.cwd.startsWith("~"));
  assert.match(state.workspaces[0]!.cwd, /Desktop\/my-ios-app$/);
});

test("settings hot-reload, and a bad edit keeps the last good state", () => {
  const path = configFile(twoRepos);
  const settings = new WorkSettings(path, { exists: everywhere });
  assert.equal(settings.current().maxConcurrent, 2);
  edit(path, { ...twoRepos, maxConcurrent: 4 });
  assert.equal(settings.current().maxConcurrent, 4, "no restart needed");
  edit(path, { ...twoRepos, default: "ghost" });
  assert.equal(settings.current().maxConcurrent, 4, "rejected edit keeps what worked");
  assert.equal(settings.current().defaultAgent, "claude");
});

test("update rewrites only the work section, atomically, and reloads", () => {
  const path = configFile({ enabled: false, cwd: "/repos/ios" });
  const settings = new WorkSettings(path, { exists: everywhere });
  const state = settings.update((work) => void (work.enabled = true));
  assert.equal(state.enabled, true);
  const written = JSON.parse(readFileSync(path, "utf8")) as Config;
  assert.equal(written.owner.sunnyUserId, "100", "other sections survive");
  assert.deepEqual(written.work?.workspaces, [{ name: "default", cwd: "/repos/ios" }], "legacy cwd became a list");
  assert.equal(written.work?.cwd, undefined);
  assert.deepEqual(readdirSync(join(path, "..")), ["ds-pet.json"], "no tmp file left behind");
  assert.throws(() => settings.update((work) => void (work.default = "ghost")));
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as Config).work?.default, undefined, "a rejected update writes nothing");
});

const fleet: Config["work"] = {
  enabled: true,
  workspaces: [{ name: "ios", cwd: "/repos/ios" }],
  agents: [
    { name: "cc", extends: "claude", env: { CLAUDE_CONFIG_DIR: "~/.claude-accounts/default" } },
    { name: "ccds", extends: "claude", cmd: "ccds", vendor: "deepseek", cap: 3, tiers: { scout: [] } },
  ],
  lanes: {
    ask: { tier: "scout", use: ["ccds", "claude", "cc"] },
    light: { tier: "scout", use: ["ccds", "claude"] },
    heavy: { tier: "core", use: ["claude", "cc", "codex"] },
  },
};

test("lanes name a tier and the backends to try; a backend without the tier is rejected", () => {
  const state = normalizeWork(fleet, everywhere);
  assert.deepEqual(state.lanes.heavy, { timeoutSec: 1800, priority: 0, tier: "core", use: ["claude", "cc", "codex"] });
  assert.deepEqual(candidatesFor(state, { ...state.workspaces[0]!, agent: "codex" }, "heavy"), ["codex", "claude", "cc"], "a workspace's own agent goes first");
  assert.throws(() => normalizeWork({ ...fleet, lanes: { heavy: { tier: "core", use: ["ccds"] } } }, everywhere), /要 core 档，ccds 的 tiers 里没有/);
  assert.throws(() => normalizeWork({ ...fleet, lanes: { ask: { use: ["ghost"] } } }, everywhere), /ghost/);
  assert.throws(() => normalizeWork({ ...fleet, agents: [{ name: "x", extends: "ghost" }] }, everywhere), /ghost 不存在/);
});

// MARK: commands

test("work commands", () => {
  assert.deepEqual(parseWorkCommand("work"), { kind: "status" });
  assert.deepEqual(parseWorkCommand("@大肥鱼 work 状态"), { kind: "status" });
  assert.deepEqual(parseWorkCommand("work 开"), { kind: "toggle", enabled: true });
  assert.deepEqual(parseWorkCommand("work off"), { kind: "toggle", enabled: false });
  assert.deepEqual(parseWorkCommand("work 用 agy"), { kind: "use", agent: "agy" });
  assert.deepEqual(parseWorkCommand("work android 用 agy"), { kind: "use", agent: "agy", scope: "android" });
  assert.deepEqual(parseWorkCommand("work 轻 用 ccds"), { kind: "use", agent: "ccds", scope: "轻" });
  assert.deepEqual(parseWorkCommand("work 统计"), { kind: "stats" });
  assert.deepEqual(parseWorkCommand("work 恢复"), { kind: "recover" });
  assert.equal(parseWorkCommand("workflow 怎么配"), undefined);
  assert.equal(parseWorkCommand("我在 work"), undefined);
});

test("plan replies", () => {
  assert.deepEqual(parsePlanReply("通过"), { action: "approve" });
  assert.deepEqual(parsePlanReply("P5 通过"), { action: "approve", runId: 5 });
  assert.deepEqual(parsePlanReply("通过 P5"), { action: "approve", runId: 5 });
  assert.deepEqual(parsePlanReply("算了"), { action: "cancel" });
  assert.deepEqual(parsePlanReply("改 先别动数据库"), { action: "revise", note: "先别动数据库" });
  assert.deepEqual(parsePlanReply("P3 改：补上测试\n再看看 mac"), { action: "revise", note: "补上测试\n再看看 mac", runId: 3 });
  assert.equal(parsePlanReply("改天再说"), undefined, "改 needs a separator");
  assert.deepEqual(parsePlanReply("P5 升级"), { action: "upgrade", runId: 5 });
  assert.deepEqual(parsePlanReply("P5 停"), { action: "cancel", runId: 5 });
  assert.equal(parsePlanReply("停"), undefined, "停 needs a run: alone it is a word");
  assert.equal(parsePlanReply("通过了吗"), undefined);
});

test("the conclusion is the 结论 line, else the first line", () => {
  assert.equal(conclusionOf("# Plan\n**结论：** 改 Cache 的锁\n## 细节"), "改 Cache 的锁");
  assert.equal(conclusionOf("先看日志\n再说"), "先看日志");
  assert.equal(conclusionOf(`结论：${"长".repeat(200)}`).length, 101);
  assert.equal(conclusionOf("# 结论：改锁"), "改锁");
  assert.equal(conclusionOf("## 结论：\n改锁\n## 细节"), "改锁", "heading with the sentence below it");
  assert.equal(conclusionOf("# 结论 ：改锁"), "改锁", "a space before the colon");
});

test("workspace pick: named > record platform > first", () => {
  const state = normalizeWork(twoRepos, everywhere);
  assert.equal(pickWorkspace(state, "看下 android 的登录", ["ios"]).name, "android", "named beats platform");
  assert.equal(pickWorkspace(state, "看下 iOS 相册", []).name, "ios", "aliases count, case-insensitively");
  assert.equal(pickWorkspace(state, "看下 SPB-0123", ["android"]).name, "android");
  assert.equal(pickWorkspace(state, "看下这个", []).name, "ios");
  assert.equal(pickWorkspace(state, "看下 iosevka 字体", []).name, "ios", "no workspace matched, falls back to the first");
  assert.equal(pickWorkspace(state, "看下 androidx 升级", ["ios"]).name, "ios", "androidx is not android");
});

// MARK: pool

type Said = { chat: Chat; text: string; replyTo?: string };
type HarnessOptions = { run: RunCmd; work?: Config["work"]; record?: RecordRef; available?: boolean | ((cmd: string) => boolean); lane?: string; store?: Store };

function harness(options: HarnessOptions = { run: async () => ({ stdout: "", stderr: "" }) }) {
  const path = configFile(options.work ?? twoRepos);
  const settings = new WorkSettings(path, { exists: everywhere });
  const store = options.store ?? new Store(":memory:");
  const said: Said[] = [];
  const plansDir = mkdtempSync(join(tmpdir(), "ds-pet-plans-"));
  const have = options.available ?? true;
  const pool = new WorkPool({
    settings,
    store,
    base: { byPublicId: async () => (options.record ? { kind: "bug", record: options.record } : undefined) },
    say: async (chat, text, replyTo) => void said.push({ chat, text, ...(replyTo ? { replyTo } : {}) }),
    owner: { id: ownerId, name: "alex" },
    selfId,
    plansDir,
    run: options.run,
    available: async (spec) => (typeof have === "function" ? have(spec.cmd) : have),
    sleep: async () => {},
    ...(options.lane ? { model: { completeJSON: async <T>() => ({ lane: options.lane, reason: "模型说的" }) as T } } : {}),
  });
  return { pool, store, said, settings, path, plansDir };
}

/** A fake CLI that answers when released, recording what it was asked. */
function gatedRun() {
  const calls: { command: string; args: string[]; cwd: string; env?: Record<string, string>; signal?: AbortSignal }[] = [];
  const settle: { resolve: (stdout: string) => void; reject: (error: Error) => void }[] = [];
  const run: RunCmd = (command, args, _timeout, cwd, options) => {
    calls.push({ command, args, cwd, ...options });
    return new Promise((resolve, reject) => {
      settle.push({ resolve: (stdout) => resolve({ stdout, stderr: "" }), reject });
      options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };
  const answer = (index: number, result: string, session = "sess-1") =>
    settle[index]!.resolve(JSON.stringify({ result, session_id: session, total_cost_usd: 0.5 }));
  const fail = (index: number, output: string) => settle[index]!.reject(Object.assign(new Error("exit 1"), { stdout: JSON.stringify({ result: output }) }));
  return { run, calls, answer, fail };
}

/** Lets the pool's background work (a finished run handing its slot on) catch up. */
async function until(done: () => boolean) {
  for (let turn = 0; turn < 200 && !done(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(done(), "the pool never got there");
}

const ask = (text: string, overrides = {}) =>
  inbound({ fromUserId: ownerId, text, mentionedUserIds: [selfId], ...overrides });

test("a task acks at once, plans in the background, and the plan goes to the owner", async () => {
  const fake = gatedRun();
  const { pool, said, store, plansDir } = harness({ run: fake.run });
  const message = ask("work 看下 相册闪退");
  await pool.start("work 看下 相册闪退", message);
  assert.equal(said.length, 1, "the ack is out before the agent answers");
  assert.equal(said[0]!.text, "P1 开工（重）：ios · claude，plan 出来给 alex 审");
  assert.equal(said[0]!.replyTo, message.id);
  assert.equal(fake.calls[0]!.cwd, "/repos/ios");
  assert.match(fake.calls[0]!.args[1]!, /## 任务\n看下 相册闪退/, "the leading work is not part of the task");

  fake.answer(0, "结论：ImageCache 的锁顺序反了\n## 改法\n1. …");
  await pool.settled();
  const dm = said.find((line) => line.chat.kind === "dm")!;
  assert.deepEqual(dm.chat, { kind: "dm", userId: ownerId });
  assert.match(dm.text, /ImageCache 的锁顺序反了\n## 改法/, "the whole plan goes to the DM");
  assert.match(dm.text, /回「通过」「改 …」「算了」（P1）$/);
  const group = said.at(-1)!;
  assert.deepEqual(group.chat, { kind: "group", groupId });
  assert.equal(group.text, "P1 plan 好了：ImageCache 的锁顺序反了，alex 审核中", "the group only gets the conclusion");
  const run = store.workRun(1)!;
  assert.deepEqual([run.status, run.sessionId, run.agent, run.lane, run.cost], ["review", "sess-1", "claude", "heavy", 0.5]);
  assert.match(readFileSync(join(plansDir, "P1.md"), "utf8"), /锁顺序反了/);
});

test("over the cap a task waits its turn, and the most urgent goes first", async () => {
  const fake = gatedRun();
  const { pool, said, store } = harness({ run: fake.run });
  await pool.start("看下 一", ask("看下 一"));
  await pool.start("看下 android 二", ask("看下 android 二"));
  await pool.start("重 看下 三", ask("重 看下 三"));
  await pool.start("查 四 在哪", ask("查 四 在哪"));
  assert.equal(fake.calls.length, 2, "maxConcurrent is 2");
  assert.equal(said[2]!.text, "P3 排队中（重）：ios，前面 2 单");
  assert.equal(said[3]!.text, "P4 排队中（查）：ios，前面 3 单");
  assert.match((await pool.control("work 状态", { dm: true }))!, /在跑：P1 重 ios · claude 1 分钟；P2 重 android · codex 1 分钟\n排队：P4 查 ios；P3 重 ios/);
  fake.answer(0, "结论：一");
  await until(() => fake.calls.length === 3);
  assert.equal(store.workRun(4)?.status, "running", "the question jumped the plan that was queued before it");
  assert.equal(store.workRun(3)?.status, "queued");
  fake.answer(1, "结论：二");
  fake.answer(2, "结论：四在这");
  await until(() => fake.calls.length === 4);
  fake.answer(3, "结论：三");
  await pool.settled();
  assert.deepEqual([1, 2, 3, 4].map((id) => store.workRun(id)?.status), ["review", "review", "review", "done"]);
});

test("the queue has a limit", async () => {
  const fake = gatedRun();
  const { pool, said } = harness({ run: fake.run, work: { ...twoRepos, maxConcurrent: 1, maxQueued: 1 } });
  await pool.start("看下 一", ask("看下 一"));
  await pool.start("看下 二", ask("看下 二"));
  await pool.start("看下 三", ask("看下 三"));
  assert.equal(said.at(-1)!.text, "排着 1 单了，清一清再派（work 状态）");
  assert.equal(fake.calls.length, 1);
});

test("an ask is answered where it was asked, with nobody reviewing", async () => {
  const fake = gatedRun();
  const { pool, said, store } = harness({ run: fake.run, work: fleet, lane: "ask" });
  const message = ask("work 启动页动画怎么实现的");
  await pool.start("work 启动页动画怎么实现的", message);
  assert.equal(said[0]!.text, "P1 开工（查 · 模型说的）：ios · ccds，查完直接回这里");
  assert.equal(fake.calls[0]!.command, "ccds", "the lane's first backend");
  assert.doesNotMatch(fake.calls[0]!.args.join(" "), /--model/, "ccds's scout tier is its own default model");
  assert.match(fake.calls[0]!.args[1]!, /直接回答问题/);
  assert.deepEqual(fake.calls[0]!.args.slice(2, 4), ["--permission-mode", "plan"], "still read-only");
  fake.answer(0, "结论：用的 Lottie\nAvatarView.swift:42");
  await pool.settled();
  assert.equal(said.length, 2);
  assert.deepEqual(said[1]!.chat, { kind: "group", groupId });
  assert.equal(said[1]!.replyTo, message.id);
  assert.match(said[1]!.text, /^P1（ios · ccds · \d+s）\n结论：用的 Lottie\nAvatarView.swift:42$/);
  assert.equal(store.workRun(1)?.status, "done");
  assert.equal(await pool.control("通过", { dm: true }), undefined, "nothing to review");
});

test("the model's lane picks the tier; a light plan that says 升级 is redone as heavy", async () => {
  const fake = gatedRun();
  const { pool, said, store } = harness({ run: fake.run, work: fleet, lane: "light" });
  await pool.start("登录按钮文案改成继续", ask("登录按钮文案改成继续", { chat: { kind: "dm", userId: ownerId }, mentionedUserIds: [] }));
  assert.match(said[0]!.text, /^P1 开工（轻 · 模型说的）：ios · ccds/);
  assert.match(fake.calls[0]!.args[1]!, /这是一个小改动/);
  fake.answer(0, "**升级：** 文案散在 5 个文件里，还有拼接逻辑");
  await until(() => fake.calls.length === 2);
  assert.equal(said.at(-1)!.text, "P1 不是小改动（文案散在 5 个文件里，还有拼接逻辑），按重任务重出 plan");
  assert.equal(fake.calls[1]!.command, "claude", "heavy's first backend, not the one that gave up");
  const second = fake.calls[1]!.args;
  assert.equal(second[second.indexOf("--model") + 1], "opus", "heavy runs on the core tier");
  assert.doesNotMatch(second.join(" "), /--resume/, "a different backend starts a new conversation");
  fake.answer(1, "结论：抽一个文案表");
  await pool.settled();
  assert.deepEqual([store.workRun(1)?.lane, store.workRun(1)?.status], ["heavy", "review"]);

  // The owner can do the same by hand.
  await pool.start("轻 改个颜色", ask("轻 改个颜色", { chat: { kind: "dm", userId: ownerId }, mentionedUserIds: [] }));
  fake.answer(2, "结论：Theme.swift:10 → #FFF → #EEE");
  await pool.settled();
  assert.match(said.at(-1)!.text, /（P2）；没这么简单就回「升级」$/);
  assert.equal(await pool.control("P2 升级", { dm: true }), "P2 按重任务重出 plan（claude）");
  assert.equal(await pool.control("P1 升级", { dm: true }), "P1 已经是重任务了");
  fake.answer(3, "结论：v2");
  await pool.settled();
});

test("out of quota: the pool rests, and the run moves to the next account by itself", async () => {
  const fake = gatedRun();
  const { pool, said, store } = harness({ run: fake.run, work: fleet });
  await pool.start("看下 闪退", ask("看下 闪退"));
  assert.equal(fake.calls[0]!.command, "claude");
  assert.equal(fake.calls[0]!.env, undefined);
  fake.fail(0, "Claude usage limit reached. Try again in 40 minutes.");
  await until(() => fake.calls.length === 2);
  assert.equal(fake.calls[1]!.command, "claude", "cc is the same CLI…");
  assert.deepEqual(fake.calls[1]!.env, { CLAUDE_CONFIG_DIR: "~/.claude-accounts/default" }, "…on the second account");
  assert.equal(said.length, 1, "nobody is told: nothing failed");
  assert.match((await pool.control("work 状态", { dm: true }))!, /额度池：cc 1\/2 · ccds 0\/3 · claude 额度用完，到 \d\d:\d\d · codex 0\/3/);

  // While claude rests, the next heavy task goes straight to cc and says why.
  await pool.start("看下 另一个", ask("看下 另一个"));
  assert.match(said.at(-1)!.text, /^P2 开工（重）：ios · cc，plan 出来给 alex 审；claude 冷却到 \d\d:\d\d$/);
  fake.answer(1, "结论：一");
  fake.answer(2, "结论：二");
  await pool.settled();
  assert.deepEqual([store.workRun(1)?.agent, store.workRun(1)?.tried, store.workRun(1)?.status], ["cc", ["claude"], "review"]);

  assert.equal(await pool.control("work 恢复", { dm: true }), "冷却都清了，排队的重新派");
  await pool.start("看下 第三个", ask("看下 第三个"));
  assert.equal(fake.calls[3]!.env, undefined, "claude is back");
  fake.answer(3, "结论：三");
  await pool.settled();
});

test("a logged-out backend tells the owner; when every backend is gone the run fails with the last reason", async () => {
  const fake = gatedRun();
  const { pool, said, store } = harness({ run: fake.run });
  await pool.start("看下 闪退", ask("看下 闪退"));
  fake.fail(0, "Failed to authenticate. API Error: 403");
  await pool.settled();
  assert.match(said[1]!.text, /^claude 登录失效了：Failed to authenticate. API Error: 403\n先停用到 \d\d:\d\d，处理好回「work 恢复」$/);
  assert.deepEqual(said[1]!.chat, { kind: "dm", userId: ownerId });
  assert.equal(said.at(-1)!.text, "P1 没跑成：Failed to authenticate. API Error: 403（claude 试过了）");
  assert.equal(store.workRun(1)?.status, "failed");
});

test("a dropped connection is retried on the same backend; a task's own failure is not", async () => {
  let calls = 0;
  const flaky = harness({
    run: async () => {
      calls += 1;
      if (calls < 3) throw new Error("socket hang up");
      return { stdout: JSON.stringify({ result: "结论：好了" }), stderr: "" };
    },
  });
  await flaky.pool.start("看下 闪退", ask("看下 闪退"));
  await flaky.pool.settled();
  assert.equal(calls, 3);
  assert.equal(flaky.store.workRun(1)?.status, "review");

  let tries = 0;
  const broken = harness({ run: async () => ((tries += 1), Promise.reject(new Error("找不到这个仓库"))) });
  await broken.pool.start("看下 闪退", ask("看下 闪退"));
  await broken.pool.settled();
  assert.equal(tries, 1, "another model would only burn quota on it");
  assert.match(broken.said.at(-1)!.text, /^P1 没跑成：.*找不到这个仓库/);
});

test("a backend that is not installed is skipped; with none left the task says so", async () => {
  const fake = gatedRun();
  const some = harness({ run: fake.run, work: fleet, available: (cmd) => cmd !== "ccds", lane: "ask" });
  await some.pool.start("头像在哪画的", ask("头像在哪画的"));
  assert.match(some.said[0]!.text, /ios · claude，查完直接回这里；ccds 没装$/);
  fake.answer(0, "结论：AvatarView");
  await some.pool.settled();

  const none = harness({ run: fake.run, available: false });
  await none.pool.start("看下 闪退", ask("看下 闪退"));
  assert.equal(none.said.length, 1);
  assert.equal(none.said[0]!.text, "P1 没跑成：没有能接的 agent（claude 没装）");
});

test("P1 停 stops a run in flight and frees its slot", async () => {
  const fake = gatedRun();
  const { pool, said, store } = harness({ run: fake.run, work: { ...twoRepos, maxConcurrent: 1 } });
  await pool.start("看下 一", ask("看下 一"));
  await pool.start("看下 二", ask("看下 二"));
  assert.match((await pool.control("P1 通过", { dm: true }))!, /P1 现在是「在跑」，要停回「P1 停」/);
  assert.equal(await pool.control("P1 停", { dm: true }), "P1 关了");
  assert.equal(fake.calls[0]!.signal?.aborted, true, "the process is killed");
  await until(() => fake.calls.length === 2);
  assert.equal(store.workRun(1)?.status, "cancelled");
  assert.equal(said.some((line) => /P1 没跑成/.test(line.text)), false, "a stop is not a failure");
  fake.answer(1, "结论：二");
  await pool.settled();
});

test("改 continues the agent's session; 通过 announces and lands on the Thread", async () => {
  const fake = gatedRun();
  const record: RecordRef = {
    recordId: "rec1",
    publicId: "SPB-0123",
    title: "相册闪退",
    status: "修复中",
    detail: "打开相册就闪退",
    priority: "P0",
    platforms: ["android"],
    people: {},
  };
  const { pool, said, store } = harness({ run: fake.run, record });
  await pool.start("看下 SPB-0123", ask("看下 SPB-0123"));
  assert.equal(fake.calls[0]!.cwd, "/repos/android", "the record's platform picked the workspace");
  assert.equal(said[0]!.text, "P1 开工（重）：android · codex，plan 出来给 alex 审", "android runs codex");
  assert.equal(store.workRun(1)?.priority, 5, "a P0 record goes ahead of other heavy work");
  fake.answer(0, "结论：v1");
  await pool.settled();

  // codex has no resume, so the revision re-prompts with the previous plan.
  assert.match((await pool.control("改 先别动数据库", { dm: true }))!, /P1 按意见重做中（codex）/);
  assert.equal(store.workRun(1)?.status, "revising");
  const revision = fake.calls[1]!.args.join(" ");
  assert.match(revision, /## 上一版 plan\n结论：v1/);
  assert.match(revision, /先别动数据库/);
  fake.answer(1, "结论：v2 不动数据库");
  await pool.settled();
  assert.equal(said.filter((line) => line.chat.kind === "group").length, 2, "a revision does not ping the group again");
  assert.equal(store.workRun(1)?.revisions, 1);

  assert.match((await pool.control("通过", { dm: true }))!, /P1 通过，群里说了/);
  assert.equal(said.at(-1)!.text, "P1 plan 通过 ✅：v2 不动数据库");
  assert.equal(store.workRun(1)?.status, "approved");
  assert.equal(store.recentThreadEvents("SPB-0123", 5).at(-1)?.text, "P1 plan 通过：v2 不动数据库");
  assert.match((await pool.control("通过", { dm: true })) ?? "none", /none/, "nothing left to review: not a plan reply");
  assert.match((await pool.control("P1 算了", { dm: true }))!, /不在待审/);
  assert.match((await pool.control("work 统计", { dm: true }))!, /重 · codex：1 单，成 1 败 0，平均 \d+s，改 1 次，\$1\.00/);
});

test("with a resumable CLI and a session, 改 resumes instead of re-sending everything", async () => {
  const fake = gatedRun();
  const { pool, store } = harness({ run: fake.run });
  await pool.start("看下 闪退", ask("看下 闪退"));
  fake.answer(0, "结论：v1", "sess-42");
  await pool.settled();
  assert.match((await pool.control("改 补测试", { dm: true }))!, /接着上次的会话/);
  const args = fake.calls[1]!.args;
  assert.equal(args[args.indexOf("--resume") + 1], "sess-42");
  assert.doesNotMatch(args.join(" "), /上一版 plan/);
  fake.fail(1, "找不到文件");
  await pool.settled();
  assert.equal(store.workRun(1)?.status, "review", "a revision that fails leaves the previous plan to review");
  assert.equal((await pool.control("算了", { dm: true }))!, "P1 关了");
});

test("the agent sees the Thread's discussion and the group's talk; a DM brings no summary", async () => {
  const fake = gatedRun();
  const { pool, store } = harness({ run: fake.run });
  store.attachThreadEvent({ threadId: "SPB-0123", messageId: "e1", chat: "group:555", speakerId: "2", speakerName: "小王", text: "iOS 17 才会闪", at: 1 });
  store.set(summaryKey(chatKey({ kind: "group", groupId })), "· 相册闪退：小王在查");
  store.appendChat("group:555", { speakerId: "3", speakerName: "小李", isSelf: false, text: "我这边复现不了", at: 2 });
  await pool.start("看下 SPB-0123", ask("看下 SPB-0123"));
  const prompt = fake.calls[0]!.args.join(" ");
  assert.match(prompt, /## 围绕它的讨论\n- 小王：iOS 17 才会闪/);
  assert.match(prompt, /## 群里最近在聊\n· 相册闪退：小王在查\n- 小李：我这边复现不了/);
  assert.match(prompt, /只读/);

  store.set(summaryKey(chatKey({ kind: "dm", userId: ownerId })), "私聊里的秘密");
  await pool.start("看下 闪退", ask("看下 闪退", { chat: { kind: "dm", userId: ownerId }, mentionedUserIds: [] }));
  assert.doesNotMatch(fake.calls[1]!.args.join(" "), /私聊里的秘密/);
  fake.answer(0, "结论：a");
  fake.answer(1, "结论：b");
  await pool.settled();
});

test("a quoted report is the problem itself", async () => {
  const fake = gatedRun();
  const { pool } = harness({ run: fake.run });
  await pool.start("看下", ask("看下", { quoted: { id: "q1", fromUserId: 200n, text: "Mac 上切换标签页必闪退" } }));
  assert.match(fake.calls[0]!.args.join(" "), /## 被回复的消息\nMac 上切换标签页必闪退/);
  fake.answer(0, "结论：x");
  await pool.settled();
});

test("a restart puts the runs it interrupted back in the queue", async () => {
  const store = new Store(":memory:");
  const first = gatedRun();
  const before = harness({ run: first.run, store });
  await before.pool.start("看下 闪退", ask("看下 闪退"));
  assert.equal(store.workRun(1)?.status, "running");

  // The process died here: a new pool over the same store.
  const second = gatedRun();
  const after = harness({ run: second.run, store });
  await until(() => second.calls.length === 1);
  second.answer(0, "结论：找到了");
  await after.pool.settled();
  assert.equal(store.workRun(1)?.status, "review");
  assert.match(after.said.at(-1)!.text, /^P1 plan 好了：找到了/, "the group still hears the result");
});

test("a database from before lanes keeps its runs and takes the new statuses", () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-pet-db-"));
  const path = join(dir, "memory.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE work_runs (
    id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, agent TEXT NOT NULL, prompt TEXT NOT NULL, thread_id TEXT,
    origin_chat TEXT NOT NULL, origin_message_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'review', 'revising', 'approved', 'cancelled', 'failed')),
    session_id TEXT, summary TEXT NOT NULL DEFAULT '', plan TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX work_runs_status ON work_runs (status, id);
    INSERT INTO work_runs VALUES (7, 'ios', 'claude', 'p', 'SPB-0001', 'group:1', 'm1', 'approved', 's', '结论', 'plan', 1, 2);`);
  old.close();
  const store = new Store(path);
  const kept = store.workRun(7)!;
  assert.deepEqual([kept.status, kept.threadId, kept.plan, kept.lane, kept.tried, kept.cost], ["approved", "SPB-0001", "plan", "heavy", [], null]);
  const id = store.addRun({ workspace: "ios", prompt: "x", threadId: null, originChat: "group:1", originMessageId: null, lane: "ask" });
  assert.equal(id, 8);
  store.updateRun(id, { status: "done", tried: ["claude", "cc"] });
  assert.deepEqual([store.workRun(id)?.status, store.workRun(id)?.tried], ["done", ["claude", "cc"]]);
  assert.equal(new Store(path).workRun(7)?.status, "approved", "opening it again changes nothing");
});

test("work commands change the file and take effect at once", async () => {
  const { pool, path } = harness({ run: async () => ({ stdout: "", stderr: "" }) });
  assert.match((await pool.control("work 状态", { dm: true }))!, /work：开 · 默认 claude · 同时最多 2 单\n工作区：\n- ios → claude/);
  assert.equal(await pool.control("work android 用 agy", { dm: true }), "android 以后用 agy");
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as Config).work?.workspaces?.[1]?.agent, "agy");
  assert.equal(await pool.control("work 轻 用 agy", { dm: true }), "轻任务以后先找 agy");
  assert.deepEqual((JSON.parse(readFileSync(path, "utf8")) as Config).work?.lanes, { light: { use: ["agy", "claude"] } });
  assert.match((await pool.control("work 状态", { dm: true }))!, /车道：查 → claude · 轻 → agy\/claude · 重 → claude/);
  assert.equal(await pool.control("work 关", { dm: true }), "work 关了");
  assert.equal(pool.enabled, false);
  assert.match((await pool.control("work 用 ghost", { dm: true }))!, /没有叫 ghost 的 agent/);
  assert.match((await pool.control("work mac 用 agy", { dm: true }))!, /没有叫 mac 的工作区/);
  assert.equal(await pool.control("通过", { dm: false }), undefined, "plan reviews only in the DM");
  assert.equal(await pool.control("work 统计", { dm: true }), "近 30 天还没有跑过的单");
});

test("a lane cannot be pointed at a backend without its tier; the default moves to the front of every lane", async () => {
  const { pool, path } = harness({ run: async () => ({ stdout: "", stderr: "" }), work: fleet });
  assert.match((await pool.control("work 重 用 ccds", { dm: true }))!, /^改不了：work.lanes.heavy 要 core 档，ccds 的 tiers 里没有$/);
  assert.equal(await pool.control("work 用 cc", { dm: true }), "默认 agent 换成 cc");
  const lanes = (JSON.parse(readFileSync(path, "utf8")) as Config).work!.lanes!;
  assert.deepEqual([lanes.ask!.use, lanes.heavy!.use], [["cc", "ccds", "claude"], ["cc", "claude", "codex"]]);
});

test("an agent that is not installed is not switched to", async () => {
  const { pool } = harness({ run: async () => ({ stdout: "", stderr: "" }), available: false });
  assert.match((await pool.control("work 用 agy", { dm: true }))!, /agy 没装/);
});

// MARK: github

const pr = (overrides: Partial<PullRequest>): PullRequest => ({
  number: 1267,
  title: "Fix missing lines in export SPB-0123",
  url: "https://github.com/example-org/my-ios-app/pull/1267",
  state: "OPEN",
  isDraft: false,
  createdAt: "2026-11-05T03:42:53Z",
  mergedAt: null,
  author: { login: "shared-bot", is_bot: false },
  body: "also fixes spt-12",
  ...overrides,
});

test("PR events: opened and merged by people, drafts and bots skipped", () => {
  const since = Date.parse("2026-11-05T00:00:00Z");
  const events = prEvents(
    [
      pr({ mergedAt: "2026-11-05T08:27:56Z", state: "MERGED" }),
      pr({ number: 2, url: "https://github.com/example-org/my-ios-app/pull/2", isDraft: true }),
      pr({ number: 3, url: "https://github.com/example-org/my-ios-app/pull/3", author: { login: "dependabot", is_bot: true } }),
      pr({ number: 4, url: "https://github.com/example-org/my-ios-app/pull/4", createdAt: "2026-10-01T00:00:00Z" }),
    ],
    since,
  );
  assert.deepEqual(
    events.map((event) => event.key),
    ["https://github.com/example-org/my-ios-app/pull/1267#opened", "https://github.com/example-org/my-ios-app/pull/1267#merged"],
  );
  assert.deepEqual(events[0]!.refs, ["SPB-0123", "SPT-0012"], "every id in title and body");
  assert.equal(events[0]!.repo, "my-ios-app");
  assert.equal(
    renderPrEvent(events[1]!, new Map([["SPB-0123", "待验收"]])),
    "🔀 my-ios-app #1267 已合并：Fix missing lines in export SPB-0123（shared-bot） · SPB-0123 待验收、SPT-0012",
  );
  const author = events[1]!.pr.author;
  events[1]!.pr.author = { ...author, id: "U_shared-bot" };
  assert.match(renderPrEvent(events[1]!, new Map(), (user) => (user.id === "U_shared-bot" ? "Bob" : undefined)), /SPB-0123（Bob） · /, "a bound author shows by name, matched by id");
});

test("the watch is silent on its first poll, then notifies once per event", async () => {
  const store = new Store(":memory:");
  const sent: { group: string; text: string }[] = [];
  let prs: PullRequest[] = [];
  const runs: string[][] = [];
  const watch = new GithubWatch({
    settings: { current: () => normalizeWork({ ...twoRepos, github: { pollSec: 60 } }, everywhere) },
    store,
    base: { byPublicId: async () => undefined, table: (kind) => testConfig().secretary.base[kind] },
    defaultGroup: "555",
    notify: async (group, text) => void sent.push({ group, text }),
    run: async (_command, args) => (runs.push(args), { stdout: JSON.stringify(prs), stderr: "" }),
  });
  const start = Date.parse("2026-11-05T08:00:00Z");
  assert.deepEqual(await watch.poll(start), [], "first poll only sets the cursor");
  assert.equal(runs.length, 0);
  prs = [pr({ mergedAt: "2026-11-05T08:27:56Z", createdAt: "2026-11-05T08:10:00Z", state: "MERGED" })];
  const first = await watch.poll(start + 60 * 60_000);
  assert.equal(first.length, 2, "opened and merged");
  assert.equal(runs.length, 2, "one gh call per workspace");
  assert.match(runs[0]!.join(" "), /--search updated:>=2026-11-05T07:55:00Z/, "reads a little before the cursor");
  assert.deepEqual(await watch.poll(start + 2 * 60 * 60_000), [], "already told");
  assert.equal(sent[0]!.group, "555");
  assert.equal(store.recentThreadEvents("SPB-0123", 5).length, 2, "both events land on the Thread");
});

test("a failed gh read keeps the cursor so the gap is covered next time", async () => {
  const store = new Store(":memory:");
  let fail = true;
  const watch = new GithubWatch({
    settings: { current: () => normalizeWork({ cwd: "/repos/ios", github: {} }, everywhere) },
    store,
    base: { byPublicId: async () => undefined, table: (kind) => testConfig().secretary.base[kind] },
    defaultGroup: "555",
    notify: async () => {},
    run: async () => {
      if (fail) throw new Error("network");
      return { stdout: "[]", stderr: "" };
    },
  });
  await watch.poll(1_000_000);
  await watch.poll(2_000_000);
  assert.equal(store.get("github.cursor"), "1000000");
  fail = false;
  await watch.poll(3_000_000);
  assert.equal(store.get("github.cursor"), "3000000");
});

test("a merge @s the requirement's PM / 设计 and the platform's 测试, DMs each once, names the unbound", async () => {
  const store = new Store(":memory:");
  store.bindPerson({ sunnyUid: "201", larkOpenId: "ou_pm", name: "Carol", source: "auto" });
  store.bindPerson({ sunnyUid: "202", larkOpenId: "ou_reporter", name: "小王", source: "auto" });
  const records: Record<string, FoundRecord> = {
    "SPT-0012": {
      ref: "SPT-0012",
      kind: "todo",
      record: {
        recordId: "rec12", publicId: "SPT-0012", title: "导出补行", status: "验收中", detail: "", priority: "P1", platforms: ["ios"],
        people: { PM: [{ id: "ou_pm", name: "Carol" }], 设计: [{ id: "ou_ui", name: "小美" }], 开发: [{ id: "ou_dev", name: "Frank" }] },
      },
    },
    "SPB-0123": {
      ref: "SPB-0123",
      kind: "bug",
      record: {
        recordId: "rec123", publicId: "SPB-0123", title: "导出少行", status: "待验收", detail: "", priority: "P1", platforms: ["ios"],
        people: { 提交人: [{ id: "ou_reporter", name: "小王" }] },
      },
    },
  };
  const sent: { text: string; mention?: bigint[] }[] = [];
  const dms: { userId: bigint; text: string }[] = [];
  let prs: PullRequest[] = [];
  const watch = new GithubWatch({
    settings: { current: () => normalizeWork({ cwd: "/repos/ios", github: {} }, everywhere) },
    store,
    base: { byPublicId: async (ref) => records[ref], table: (kind) => testConfig().secretary.base[kind] },
    defaultGroup: "555",
    notify: async (_group, text, mention) => void sent.push({ text, mention }),
    dm: async (userId, text) => void dms.push({ userId, text }),
    people: { sunnyOf: (id) => store.personByLark(id) },
    qa: { ios: ["203", "201"] },
    run: async () => ({ stdout: JSON.stringify(prs), stderr: "" }),
  });
  const start = Date.parse("2026-11-05T08:00:00Z");
  await watch.poll(start);
  prs = [pr({ mergedAt: "2026-11-05T08:27:56Z", createdAt: "2026-11-01T00:00:00Z", state: "MERGED" })];
  await watch.poll(start + 60 * 60_000);
  assert.equal(sent.length, 1, "only the merge; the open predates the cursor");
  assert.deepEqual(sent[0]!.mention, [202n, 203n, 201n], "SPB-0123 is named first in the title");
  assert.match(sent[0]!.text, /请验收：小美$/, "小美 has no Sunny binding, so only her name");
  assert.equal(dms.length, 3, "one DM per person even when they are on both records");
  const carol = dms.find((dm) => dm.userId === 201n)!;
  assert.match(carol.text, /my-ios-app #1267 已合并：https:\/\/github\.com/);
  assert.match(carol.text, /SPB-0123 导出少行（待验收）\nSPT-0012 导出补行（验收中）/);
});
