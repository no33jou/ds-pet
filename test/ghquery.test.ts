import assert from "node:assert/strict";
import test from "node:test";
import { chatTools } from "../src/brain/tools.ts";
import type { RunCmd } from "../src/work/agent.ts";
import type { CardSpec } from "../src/secretary/openui.ts";
import { githubTool, searchWords } from "../src/work/ghquery.ts";
import type { Workspace } from "../src/work/settings.ts";

const workspaces: Workspace[] = [
  { name: "ios", cwd: "/repo/ios", platforms: ["ios", "mac"], aliases: [] },
  { name: "android", cwd: "/repo/android", platforms: ["android"], aliases: [] },
];

function recorder(reply: (args: string[], cwd: string) => string) {
  const calls: { args: string[]; cwd: string }[] = [];
  const run: RunCmd = async (command, args, _timeout, cwd) => {
    assert.equal(command, "gh");
    calls.push({ args, cwd });
    return { stdout: reply(args, cwd), stderr: "" };
  };
  return { calls, run };
}

test("github_query: a PR by number shows state, review, CI and runs only `gh pr view`", async () => {
  const { calls, run } = recorder(() =>
    JSON.stringify({
      number: 1267, title: "Fix crash on switching chats", url: "https://github.com/o/ios/pull/1267", state: "OPEN", isDraft: false,
      author: { login: "shared-bot" }, createdAt: "2026-11-16T03:00:00Z", mergedAt: null, baseRefName: "main", headRefName: "fix/crash",
      reviewDecision: "APPROVED", additions: 12, deletions: 3, changedFiles: 2, body: "Fixes SPB-0123",
      statusCheckRollup: [{ name: "build", conclusion: "SUCCESS" }, { name: "lint", conclusion: "FAILURE" }, { name: "test", status: "IN_PROGRESS" }],
    }),
  );
  const out = await githubTool(() => workspaces, run).tool.run(JSON.stringify({ repo: "ios", number: 1267 }));
  assert.deepEqual(calls[0]!.args.slice(0, 3), ["pr", "view", "1267"]);
  assert.equal(calls[0]!.cwd, "/repo/ios");
  assert.match(out, /打开 · 作者 shared-bot/);
  assert.match(out, /review：APPROVED/);
  assert.match(out, /CI：1 通过，1 进行中，失败：lint/);
  assert.match(out, /Fixes SPB-0123/);
});

test("github_query: search covers every workspace repo and cannot leave them", async () => {
  const { calls, run } = recorder((_args, cwd) =>
    cwd === "/repo/ios" ? JSON.stringify([{ number: 9, title: "SPB-0123 fix", url: "u", state: "MERGED", isDraft: false, author: { login: "a" }, updatedAt: "2026-11-10T00:00:00Z" }]) : "[]",
  );
  const out = await githubTool(() => workspaces, run).tool.run(JSON.stringify({ search: "SPB-0123 repo:evil/x org:evil" }));
  assert.deepEqual(calls.map((call) => call.cwd).sort(), ["/repo/android", "/repo/ios"]);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 2), ["pr", "list"]);
    assert.equal(call.args[call.args.indexOf("--search") + 1], "SPB-0123");
  }
  assert.match(out, /ios：\n#9 \[MERGED\] SPB-0123 fix/);
  assert.match(out, /android：没有/);
});

test("github_query: unknown repo, empty ask and gh failures come back as text", async () => {
  const failing: RunCmd = async () => {
    throw new Error("gh: not logged in");
  };
  const tool = githubTool(() => workspaces, failing).tool;
  assert.match(await tool.run(JSON.stringify({ repo: "web", number: 1 })), /没有这个仓库，只有：ios、android/);
  assert.match(await tool.run("{}"), /要给 number/);
  assert.match(await tool.run(JSON.stringify({ number: 1 })), /查询失败：gh: not logged in/);
  assert.match(await tool.run(JSON.stringify({ repo: "ios", search: "crash" })), /ios：查询失败/);
});

test("searchWords drops qualifiers that point outside the repo", () => {
  assert.equal(searchWords("crash  repo:a/b -org:c user:d owner:e is:merged"), "crash is:merged");
});

test("github_query is offered in team chats only, never on a proactive turn", () => {
  const github = githubTool(() => workspaces, async () => ({ stdout: "[]", stderr: "" }));
  const names = (scope: { ownerDm: boolean; team: boolean; proactive: boolean }) =>
    chatTools({}, scope, { github }).tools.map((tool) => tool.spec.function.name);
  assert.deepEqual(names({ ownerDm: false, team: true, proactive: false }), ["github_query"]);
  assert.deepEqual(names({ ownerDm: false, team: false, proactive: false }), []);
  assert.deepEqual(names({ ownerDm: true, team: true, proactive: true }), []);
});

test("github_query tells the model whose login is whose, so 「我的 PR」 becomes author:", () => {
  const { tool } = githubTool(() => workspaces, async () => ({ stdout: "[]", stderr: "" }), undefined, [
    { name: "Alex", login: "alex-gh", owner: true },
    { name: "Bob", login: "bob-x", owner: false },
  ]);
  assert.match(tool.spec.function.description ?? "", /主人 = alex-gh；Bob = bob-x。查某人的 PR（「我的 PR」「Bob 的 PR」）给 person=<账号>/);
  assert.equal(searchWords("author:alex-gh crash"), "author:alex-gh crash", "author: stays inside the repo, so it is kept");
});

test("github_query: a search sends a PR list card when every repo answered, and says so", async () => {
  const { run } = recorder((_args, cwd) =>
    cwd === "/repo/ios" ? JSON.stringify([{ number: 1320, title: "📟 @alex-gh Retry upload", url: "https://github.com/o/ios/pull/1320", state: "OPEN", isDraft: false, author: { login: "shared-bot" }, updatedAt: "2026-11-16T03:00:00Z" }]) : "[]",
  );
  const cards: CardSpec[] = [];
  const out = await githubTool(() => workspaces, run, async (card) => (cards.push(card), true)).tool.run(JSON.stringify({ search: "alex-gh in:title", state: "open" }));
  assert.match(out, /^（卡片已经发到主人私聊/);
  assert.match(out, /#1320 \[OPEN\]/, "the model still gets the text");
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.sections?.length, 1, "repos without hits are left off");
  assert.match(cards[0]!.sections![0]!.items[0]!.subtitle!, /^打开 · shared-bot · 更新 2026-11-16 \d\d:00$/);
  assert.deepEqual(cards[0]!.link, ["在 GitHub 打开", "https://github.com/o/ios/pull/1320"], "a lone hit gets its button");

  const partial = recorder((_args, cwd) => {
    if (cwd === "/repo/android") throw new Error("boom");
    return "[]";
  });
  const none: CardSpec[] = [];
  await githubTool(() => workspaces, partial.run, async (card) => (none.push(card), true)).tool.run(JSON.stringify({ search: "x" }));
  assert.equal(none.length, 0, "no card when nothing was found or a repo failed");
});

test("github_query person: title @ and author both count, deduped, newest first, with review and CI on the card", async () => {
  const pr = (number: number, title: string, author: string, updatedAt: string, extra = {}) =>
    ({ number, title, url: `https://github.com/o/ios/pull/${number}`, state: "OPEN", isDraft: false, author: { login: author }, updatedAt, ...extra });
  const { calls, run } = recorder((args, cwd) => {
    if (cwd !== "/repo/ios") return "[]";
    const search = args[args.indexOf("--search") + 1];
    if (search === "alex-gh in:title")
      return JSON.stringify([
        pr(1320, "📟 @alex-gh Retry upload", "shared-bot", "2026-11-16T03:00:00Z", { reviewDecision: "APPROVED", statusCheckRollup: [{ name: "lint", conclusion: "FAILURE" }] }),
        pr(1400, "📟 @alex-gh-bot Other", "shared-bot", "2026-11-17T03:00:00Z"),
        pr(1500, "Own PR", "alex-gh", "2026-11-15T03:00:00Z"),
      ]);
    return JSON.stringify([pr(1500, "Own PR", "alex-gh", "2026-11-15T03:00:00Z"), pr(1501, "Newer own", "alex-gh", "2026-11-17T01:00:00Z")]);
  });
  const cards: CardSpec[] = [];
  const logins = [{ name: "Alex", login: "alex-gh", owner: true }];
  const out = await githubTool(() => workspaces, run, async (card) => (cards.push(card), true), logins).tool.run(JSON.stringify({ person: "@alex-gh" }));
  assert.equal(calls.length, 4, "two searches in each repo");
  assert.ok(calls.every((call) => call.args[call.args.indexOf("--state") + 1] === "open"), "open by default");
  assert.match(out, /^（卡片已经发到主人私聊/);
  assert.match(out, /我的 PR（open）：\nios #1501 .*\nios #1320 .*review APPROVED · CI 1 失败.*\nios #1500/);
  assert.doesNotMatch(out, /#1400/, "@alex-gh-bot is someone else");
  const card = cards[0]!;
  assert.equal(card.title, "🔀 我的 PR");
  assert.deepEqual(card.sections!.map((section) => section.heading), ["ios"]);
  assert.equal(card.sections![0]!.items[1]!.title, "#1320 Retry upload", "the 📟 @login prefix is dropped");
  assert.match(card.sections![0]!.items[1]!.subtitle!, /^打开 · Review ✅ 已通过 · CI ❌ 1 项失败 · 更新 /);
  assert.deepEqual(card.callouts, [["error", "CI 失败", "#1320"]]);
  assert.match(await githubTool(() => workspaces, run).tool.run(JSON.stringify({ person: "a b" })), /不是 GitHub 账号/);
});
