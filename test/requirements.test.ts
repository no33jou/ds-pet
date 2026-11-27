import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { Store } from "../src/memory/store.ts";
import { isWeeklyDue } from "../src/scheduler/policy.ts";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { loadSkill } from "../src/brain/prompt.ts";
import { parseAdvance, parseAssignments, parsePlatforms, transitions } from "../src/secretary/requirements.ts";
import { Secretary } from "../src/secretary/secretary.ts";
import type { Directory } from "../src/sunny/directory.ts";
import type { Outgoing, Sender } from "../src/sunny/sender.ts";
import { answerPreview, inbound, ownerId, testConfig, useTool } from "./helpers.ts";

test("status verbs map onto real options; 不通过 is never read as 通过", () => {
  assert.equal(parseAdvance("SPT-12 开始做了", "todo"), "开发中");
  assert.equal(parseAdvance("SPT-12 做完了，可以验收", "todo"), "验收中");
  assert.equal(parseAdvance("SPT-12 验收通过", "todo"), "已完成");
  assert.equal(parseAdvance("SPT-12 验收不通过，打回", "todo"), "开发中");
  assert.equal(parseAdvance("SPB-3 修好了", "bug"), "待验收");
  assert.equal(parseAdvance("SPB-3 验收不通过", "bug"), "验收不通过❌");
  assert.equal(parseAdvance("SPB-3 验收通过", "bug"), "验收通过");
  assert.equal(parseAdvance("SPB-3 怎么样了", "bug"), undefined);
  // Discussion that happens to contain a verb never moves a status.
  for (const [said, kind] of [
    ["设计已完成", "todo"],
    ["设计已完成，开发下周开始", "todo"],
    ["复现了，看起来是缓存问题", "bug"],
    ["SPB-0012 iOS 修好了，Android 还没修", "bug"],
    ["思路没问题了，我明天开始修", "bug"],
  ] as const) {
    assert.equal(parseAdvance(said, kind), undefined, said);
  }
  assert.equal(parseAdvance("@大肥鱼 SPB-0012 修好了", "bug"), "待验收", "the ref and the @ do not count");
  for (const asked of ["SPB-3 修好了吗？", "SPB-3 修好了吗", "SPB-3 修好了没", "SPT-12 做完没有", "SPT-12 是不是已经验收通过", "SPB-3 修好了?"]) {
    assert.equal(parseAdvance(asked, asked.startsWith("SPB") ? "bug" : "todo"), undefined, asked);
  }
});

test("weekly is due once, on its weekday, from its time", () => {
  const friday = new Date(2026, 10, 6, 17, 31);
  assert.equal(isWeeklyDue(friday, "Fri 17:30", undefined), true);
  assert.equal(isWeeklyDue(friday, "Fri 17:30", friday.toDateString()), false);
  assert.equal(isWeeklyDue(new Date(2026, 10, 6, 17, 0), "Fri 17:30", undefined), false);
  assert.equal(isWeeklyDue(new Date(2026, 10, 7, 18, 0), "Fri 17:30", undefined), false);
  assert.equal(isWeeklyDue(friday, undefined, undefined), false);
});

const matrix = (rows: unknown[][], fields: string[], ids: string[]) => JSON.stringify({ data: { data: rows, fields, record_id_list: ids } });
const spt12 = matrix([["SPT-0012", "导出补行", ["待启动"], "原描述", "P1", ["iOS"], [{ id: "ou_dev", name: "Frank" }], null, null]], ["ID", "需求名称", "状态", "简短需求描述", "优先级", "平台", "开发", "PM", "设计"], ["rec12"]);

function harness(options: { dryRun?: boolean; extraction?: object; split?: object; skill?: string } = {}) {
  const config = testConfig();
  config.secretary.dryRun = options.dryRun ?? true;
  const lark: string[][] = [];
  const sent: Outgoing[] = [];
  const store = new Store(":memory:");
  const systems: string[] = [];
  const model: Model = {
    complete: async () => "",
    completeJSON: async <T>(messages: ChatMessage[]) =>
      (systems.push(messages[0]!.content), messages[0]!.content.includes("拆成") ? options.split : messages[0]!.content.includes("同一个问题") ? { duplicateOf: null } : options.extraction) as T,
  };
  const run: LarkRunner = async (args) => {
    lark.push(args);
    if (args[1] === "+record-batch-create") return JSON.stringify({ data: { record_id_list: ["recNEW001"] } });
    if (args[1] === "+record-get") return matrix([["SPT-0300", "新需求", ["待讨论"]]], ["ID", "需求名称", "状态"], ["recNEW001"]);
    if (args[1] === "+record-list" && args.join(" ").includes('"ID","=="')) return args.join(" ").includes("9999") ? matrix([], [], []) : spt12;
    if (args[1] === "+record-list") return matrix([], [], []);
    if (args[1] === "+record-search") return matrix([], [], []);
    return "{}";
  };
  let next = 0;
  const secretary = new Secretary({
    config,
    store,
    model,
    base: new LarkBase(config.secretary, run),
    sender: { send: async (outgoing: Outgoing) => (sent.push(outgoing), `out${(next += 1)}`) } as unknown as Sender,
    directory: { userName: async () => "小王", groupName: () => "测试群" } as unknown as Directory,
    skill: options.skill,
  });
  const writes = () => lark.filter((args) => /create|update/.test(args[1]!));
  return { secretary, lark, sent, store, writes, systems };
}

test("record_advance: the owner moves a status; dry run only prints the write; a wrong state or id is refused", async () => {
  const { secretary, sent, writes } = harness();
  assert.match(await useTool(secretary, "record_advance", { id: "spt12", state: "已修复" }), /需求只能推到：开发中 \/ 已完成 \/ 验收中/);
  assert.match(await useTool(secretary, "record_advance", { id: "第12个", state: "开发中" }), /不是记录编号/);
  assert.match(await useTool(secretary, "record_advance", { id: "SPT-9999", state: "开发中" }), /没找到 SPT-9999/);
  assert.equal(sent.length, 0, "a refusal is the model's to say, once");
  assert.equal(writes().length, 0);
  assert.match(await useTool(secretary, "record_advance", { id: "spt12", state: "开发中" }), /→ 开发中/);
  const [update] = writes();
  assert.ok(update!.includes("--dry-run"));
  assert.deepEqual(JSON.parse(update![update!.indexOf("--json") + 1]!), { update_records: { rec12: { 状态: ["开发中"] } } });
  assert.match(sent[0]!.text, /SPT-0012 待启动 → 开发中（演练模式，未写入）/);
});

test("in a group only someone on the record may move it", async () => {
  const { secretary, store, sent, writes } = harness();
  const say = inbound({ fromUserId: 201n, text: "SPT-12 做完了" });
  assert.equal(await secretary.onThread(say, "SPT-0012"), false, "not theirs: the Thread keeps it, nobody is told off");
  assert.equal(sent.length, 0);
  assert.equal(writes().length, 0);
  store.bindPerson({ sunnyUid: "201", larkOpenId: "ou_dev", name: "Frank", source: "auto" });
  await secretary.onThread(say, "SPT-0012");
  assert.match(sent[0]!.text, /→ 验收中/);
  assert.equal(writes().length, 1);
  assert.equal(await secretary.onThread(inbound({ text: "SPT-12 什么时候能好" }), "SPT-0012"), false, "not a status move: the Thread answers as before");
});

test("a requirement missing its acceptance gets one question; the reply is appended, not overwritten", async () => {
  // dryRun off with a fake lark-cli: the question is only asked once a real record exists.
  const extraction = { isWork: true, kind: "todo", title: "个人主页支持换封面图", detail: "", platforms: [], priority: "P2", keywords: [], missing: ["验收标准", "平台"] };
  const { secretary, sent, store, lark } = harness({ dryRun: false, extraction });
  const owner = inbound({ id: "src1", fromUserId: ownerId, text: "@大肥鱼 记个需求 个人主页能换封面图", mentionedUserIds: [900n] });
  await secretary.capture(owner, "todo");
  assert.equal(sent.some((outgoing) => outgoing.text.includes("还差点信息")), false, "asked only once the record exists");
  await answerPreview(secretary, store);
  const question = sent.find((outgoing) => outgoing.text.includes("还差点信息"))!;
  assert.equal(question.replyTo, "src1");
  assert.match(question.text, /做成什么样算完成？\n2\. 哪些端要做/);
  assert.equal(store.threadForMessage("out3"), "SPT-0300", "the question joins the record's Thread");

  const answer = inbound({ fromUserId: 201n, text: "iOS 和 Android，能发 9 张图就行", quoted: { id: "out3", fromUserId: 900n, text: question.text } });
  lark.length = 0;
  assert.equal(await secretary.onThread(answer, "SPT-0012"), false, "a reply to some other record's question is not an answer");
  assert.equal(await secretary.onThread(answer, "SPT-0300"), true);
  const update = lark.find((args) => args[1] === "+record-batch-update")!;
  const fields = JSON.parse(update[update.indexOf("--json") + 1]!).update_records.rec12;
  assert.equal(fields["简短需求描述"], "原描述\n\n补充（小王）：iOS 和 Android，能发 9 张图就行");
  assert.equal(await secretary.onThread(answer, "SPT-0300"), false, "asked once, answered once");
});

test("拆 SPT-12 previews; 拆分通过 creates children under 父记录 (dry run)", async () => {
  const split = { tasks: [{ title: "iOS 主页换封面", platform: "ios" }, { title: "封面图上传接口", platform: "backend" }, { title: "" }] };
  const { secretary, sent, writes } = harness({ split });
  await useTool(secretary, "record_split", { action: "propose", id: "SPT-12" });
  assert.match(sent[0]!.text, /拆成 2 条子需求[\s\S]*1\. \[iOS\] iOS 主页换封面\n2\. \[后端\] 封面图上传接口/);
  assert.equal(writes().length, 0, "nothing is written before 拆分通过");
  await useTool(secretary, "record_split", { action: "apply" });
  const creates = writes();
  assert.equal(creates.length, 2);
  for (const args of creates) assert.ok(args.includes("--dry-run"));
  const first = JSON.parse(creates[0]![creates[0]!.indexOf("--json") + 1]!).create_records[0];
  assert.deepEqual(first["父记录"], [{ id: "rec12" }], "link cells are [{id}], as 父记录 reads back");
  assert.deepEqual(first["平台"], ["iOS"]);
  assert.deepEqual(first["状态"], ["待讨论"]);
  assert.match(sent[1]!.text, /SPT-0012 拆好了：SPT-DRY SPT-DRY（演练模式，未写入）/);
  await useTool(secretary, "record_split", { action: "apply" });
  assert.equal(sent[2]!.text, "没有待确认的拆分");
});

test("lark_board project reads both tables, open plus waiting-for-acceptance; mine stays personal", async () => {
  const { secretary, lark } = harness();
  await useTool(secretary, "lark_board", { view: "project" });
  const lists = lark.filter((args) => args[1] === "+record-list");
  assert.equal(lists.length, 2);
  const todoList = lists.find((args) => args.includes("tblExampleTodo01"))!;
  const todoFilter = JSON.parse(todoList[todoList.indexOf("--filter-json") + 1]!);
  assert.ok(todoFilter.conditions[0][2].includes("验收中"));
  lark.length = 0;
  await useTool(secretary, "lark_board", { view: "mine" });
  assert.ok(lark.some((args) => args[1] === "status"), "personal board asks who I am first");
});

const skill = loadSkill("skills/sunny-base/SKILL.md");

test("the sunny-base skill loads without its frontmatter and rides along when drafting and splitting", async () => {
  assert.match(skill, /^# Sunny Base 写法规范/);
  assert.doesNotMatch(skill, /^name:/m);
  const extraction = { isWork: true, kind: "bug", title: "x", detail: "", platforms: [], priority: "P1", keywords: [] };
  const { secretary, systems } = harness({ extraction, skill, split: { tasks: [] } });
  await secretary.observe(inbound({ text: "Mac 上发图片一直失败，报错了" }));
  await useTool(secretary, "record_split", { action: "propose", id: "SPT-12" });
  assert.equal(systems.length, 2);
  for (const system of systems) assert.match(system, /团队规范（以此为准）[\s\S]*需求表写 MacOS，Bug 表写 Mac/);
});

test("every option the code writes is one the skill documents (and the table has)", () => {
  const config = testConfig().secretary.base;
  const written = [
    ...Object.values(transitions).flat().map(([, target]) => target),
    ...(["bug", "todo"] as const).flatMap((kind) => [config[kind].initialStatus, ...config[kind].activeStates, ...(config[kind].reviewStates ?? [])]),
    ...(["bug", "todo"] as const).flatMap((kind) => Object.values(config[kind].platforms)),
  ];
  for (const option of new Set(written)) assert.ok(skill.includes(option), `${option} is written but not in SKILL.md`);
});

test("assignments in a capture: role words, names up to punctuation", () => {
  assert.deepEqual(parseAssignments("记录lark ，指派人 Dana， 开发 bob"), [
    { role: "指派人", name: "Dana" },
    { role: "开发", name: "bob" },
  ]);
  assert.deepEqual(parseAssignments("记个需求 PM：小王、设计给小李"), [
    { role: "PM", name: "小王" },
    { role: "设计", name: "小李" },
  ]);
  assert.deepEqual(parseAssignments("记个 bug 闪退"), []);
});

test("platforms named in a capture", () => {
  assert.deepEqual(parsePlatforms("记录，Mac iOS"), ["ios", "mac"], "fixed order");
  assert.deepEqual(parsePlatforms("记个bug 安卓和网页"), ["android", "web"]);
  assert.deepEqual(parsePlatforms("双端都有"), ["ios", "android"]);
  assert.deepEqual(parsePlatforms("记录 macOS 端、后端也要改"), ["mac", "backend"]);
  assert.deepEqual(parsePlatforms("记录，指派人 Dana"), []);
  assert.deepEqual(parsePlatforms("机器上 macbook 记录 audios"), [], "only whole words");
});
