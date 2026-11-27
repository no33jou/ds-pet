import assert from "node:assert/strict";
import { test } from "node:test";
import type { TableConfig } from "../src/config.ts";
import type { Candidate } from "../src/memory/store.ts";
import { openuiCard, openuiPreview, prSpec } from "../src/secretary/openui.ts";

const card = {
  id: 12, kind: "bug", title: '登录页"白屏"', detail: "冷启动", platforms: ["ios"], priority: "P0",
  quote: "点了 ``` 就白屏", sourceChat: "group:1", sourceMessageId: "m", reporterId: "u", reporterName: "小王",
  duplicateOf: "SPB-0341", related: [], attachments: [], assignees: { 指派人: [{ id: "x", name: "alex" }] },
  status: "pending", createdAt: 0,
} as Candidate;
const table = { platforms: { ios: "iOS" }, platformField: "终端", assigneeField: "指派人", reporterField: "提交人" } as unknown as TableConfig;

test("an OpenUI preview is one fence, structure first, with the text answer under it", () => {
  const [open, root, ...rest] = openuiPreview(card, table).split("\n");
  assert.equal(open, "```openui");
  assert.match(root!, /^root = Card\(\[header, tags, /);
  const close = rest.indexOf("```");
  assert.ok(rest.slice(0, close).every((line) => /^\w+ = /.test(line)));
  assert.match(rest.slice(close + 1).join("\n"), /「确认」写进飞书/);
  assert.ok(rest.includes('header = CardHeader("📝 #12 待确认 · Bug", "登录页\\"白屏\\"")'));
  assert.ok(rest.includes('tags = TagBlock(["P0", "iOS"], "sm")'));
});

test("quoted backticks cannot close the fence", () => {
  const text = openuiCard(card, "测试群", new Date(0));
  assert.equal(text.match(/```/g)?.length, 2);
  assert.match(text, /\\u0060\\u0060\\u0060/);
  assert.match(text.split("\n").at(-1)!, /^1 记为Bug .* 4 合并到 SPB-0341$/);
});

const pr = {
  repo: "ios", number: 1267, title: "Fix crash on switching chats", url: "https://github.com/o/ios/pull/1267", state: "OPEN", isDraft: false,
  author: { login: "shared-bot" }, createdAt: "2026-11-16T03:00:00Z", mergedAt: null, baseRefName: "main", headRefName: "fix/crash",
  reviewDecision: "APPROVED", additions: 12, deletions: 3, changedFiles: 2,
  statusCheckRollup: [{ name: "build", conclusion: "SUCCESS" }, { name: "lint", conclusion: "FAILURE" }, { name: "test", status: "IN_PROGRESS" }],
};

test("a PR card walks 创建 → Review → CI → 合并 and links to GitHub", async () => {
  const { prSpec, program } = await import("../src/secretary/openui.ts");
  const out = program(prSpec(pr));
  assert.ok(out.includes('step1 = StepsItem("Review", "✅ 已通过")'));
  assert.ok(out.includes('step2 = StepsItem("CI", "❌ 1 项失败（1/3 通过）")'));
  assert.ok(out.includes('step3 = StepsItem("合并", "还没合并")'));
  const created = new Date(pr.createdAt);
  const hhmm = `${String(created.getHours()).padStart(2, "0")}:${String(created.getMinutes()).padStart(2, "0")}`;
  assert.match(out, new RegExp(`step0 = StepsItem\\("创建", "\\d{4}-\\d{2}-\\d{2} ${hhmm}"\\)`));
  assert.ok(out.includes('note0 = Callout("error", "CI 失败", "lint")'));
  assert.ok(out.includes('link = Buttons([Button("在 GitHub 打开", @OpenUrl("https://github.com/o/ios/pull/1267"), "secondary")])'));
});

test("a record card and my tasks", async () => {
  const { program, recordSpec, tasksSpec } = await import("../src/secretary/openui.ts");
  const record = { recordId: "r", publicId: "SPB-0098", title: "切标签页闪退\n复现：点两下", status: "未解决", detail: "", priority: "P0", platforms: ["ios" as const], people: { 指派人: [{ id: "z", name: "Bob" }], 提交人: [] } };
  const one = program(recordSpec(record, "bug", table));
  assert.ok(one.includes('header = CardHeader("SPB-0098 · Bug", "切标签页闪退")'));
  assert.ok(one.includes('tags = TagBlock(["未解决", "P0", "iOS"], "sm")'));
  assert.ok(one.includes('fields = EntityList([{left: "指派人", right: "Bob", rightVariant: "text"}], "small")'));
  assert.ok(one.includes('line0 = TextContent("复现：点两下")'));
  const mine = program(tasksSpec({ todo: [], bug: [record], waiting: 1 }));
  assert.match(mine, /^root = Card\(\[header, head0, list0, note0\]\)/);
  assert.ok(mine.includes('item0_0 = ListItem("SPB-0098 切标签页闪退", "P0")'));
});

test("github_query by number sends the PR card when it is given a way to", async () => {
  const { githubTool } = await import("../src/work/ghquery.ts");
  const cards: unknown[] = [];
  const workspaces = [{ name: "ios", cwd: "/repo/ios", platforms: [], aliases: [] }];
  const run = async () => ({ stdout: JSON.stringify({ ...pr, body: "" }), stderr: "" });
  const sent = await githubTool(() => workspaces, run, async (card) => (cards.push(card), true)).tool.run(JSON.stringify({ number: 1267 }));
  assert.equal(cards.length, 1);
  assert.match(sent, /^（卡片已经发到主人私聊/);
  const off = await githubTool(() => workspaces, run, async () => false).tool.run(JSON.stringify({ number: 1267 }));
  assert.match(off, /^ios：#1267/);
});

test("PR card: a shared account's 「📟 @login」 prefix becomes the person", () => {
  const spec = prSpec({
    repo: "ios", number: 1320, title: "📟 @alex-gh Retry upload", url: "u", state: "OPEN", isDraft: false, author: { login: "shared-bot" },
    createdAt: "2026-11-16T03:00:00Z", mergedAt: null, baseRefName: "main", headRefName: "f", reviewDecision: "", additions: 1, deletions: 0, changedFiles: 1, statusCheckRollup: [],
  });
  assert.equal(spec.title, "#1320 Retry upload");
  assert.match(spec.subtitle!, /^ios · alex-gh（shared-bot 代提） · f → main$/);
});
