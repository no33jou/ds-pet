import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { Store } from "../src/memory/store.ts";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { parseCardReply, parseConfirmReply } from "../src/secretary/cards.ts";
import { cardTools } from "../src/secretary/actions.ts";
import { prefilter } from "../src/secretary/prefilter.ts";
import { Secretary } from "../src/secretary/secretary.ts";
import type { Directory } from "../src/sunny/directory.ts";
import type { Outgoing, Sender } from "../src/sunny/sender.ts";
import { answerPreview, inbound, ownerId, selfId, testConfig, useTool } from "./helpers.ts";

const emptySearch = JSON.stringify({ data: { data: [], fields: [], record_id_list: [] } });

function harness(options: {
  extraction: object;
  duplicateOf?: string | string[] | null;
  search?: string;
  dryRun?: boolean;
  auth?: string;
  larkUserMap?: Record<string, string>;
  list?: string;
  dedupeFails?: boolean;
}) {
  const config = testConfig();
  config.secretary.dryRun = options.dryRun ?? true;
  config.secretary.larkUserMap = options.larkUserMap ?? {};
  const sent: Outgoing[] = [];
  const lark: string[][] = [];
  const store = new Store(":memory:");
  const prompts: string[] = [];
  const model: Model = {
    complete: async () => "",
    completeJSON: async <T>(messages: ChatMessage[]) => {
      if (!messages[0]!.content.includes("同一个问题")) return (prompts.push(messages.at(-1)!.content), options.extraction) as T;
      if (options.dedupeFails) throw new Error("model down");
      return { same: [options.duplicateOf ?? []].flat() } as T;
    },
  };
  const run: LarkRunner = async (args) => {
    lark.push(args);
    if (args[1] === "status") return options.auth ?? "{}";
    if (args[1] === "+record-list") return options.list ?? emptySearch;
    return args[1] === "+record-search" ? (options.search ?? emptySearch) : "{}";
  };
  const directory = { userName: async () => "小王", groupName: () => "测试群" } as unknown as Directory;
  const sender = { send: async (outgoing: Outgoing) => (sent.push(outgoing), "id") } as unknown as Sender;
  const secretary = new Secretary({ config, store, model, base: new LarkBase(config.secretary, run), sender, directory, selfId });
  return { secretary, sent, lark, store, prompts };
}

const bugAuth = JSON.stringify({ identities: { user: { openId: "ou_alex", userName: "Alex" } } });
const tasksMatrix = JSON.stringify({
  data: {
    data: [
      ["大群优化", ["开发中"], "SPT-0145", "P0"],
      ["语音转文字", ["待讨论"], "SPT-0291", "P1"],
    ],
    fields: ["需求名称", "状态", "ID", "优先级"],
    record_id_list: ["rec1", "rec2"],
  },
});

const bug = {
  isWork: true,
  kind: "bug",
  title: "Mac 切换标签页闪退",
  detail: "偶现",
  platforms: ["mac", "pc"],
  priority: "P1",
  keywords: ["闪退"],
};

test("lark_board mine: the owner's own tasks, from the board", async () => {
  const config = testConfig();
  const sent: Outgoing[] = [];
  const lark: string[][] = [];
  const store = new Store(":memory:");
  let modelCalls = 0;
  const model: Model = {
    complete: async () => (modelCalls += 1, "不该走到这里"),
    completeJSON: async <T>() => ({}) as T,
  };
  const run: LarkRunner = async (args) => {
    lark.push(args);
    if (args[1] === "status") return bugAuth;
    // The waiting-count query is the third call; only the first two return rows.
    if (args[1] === "+record-list") return lark.filter((a) => a[1] === "+record-list").length <= 2 ? tasksMatrix : emptySearch;
    return "{}";
  };
  const directory = { userName: async () => "小王", groupName: () => "测试群" } as unknown as Directory;
  const sender = { send: async (outgoing: Outgoing) => (sent.push(outgoing), "id") } as unknown as Sender;
  const secretary = new Secretary({
    config,
    store,
    model,
    base: new LarkBase(config.secretary, run),
    sender,
    directory,
  });

  assert.match(await useTool(secretary, "lark_board", { view: "mine" }), /私聊发给主人/, "asked in a group: the list goes to the DM");
  assert.equal(modelCalls, 0, "the board is read, not asked");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /SPT-0145 \[P0\] 大群优化/, "requirement title and priority");
  assert.match(sent[0]!.text, /开发中（1）/);
  assert.match(sent[0]!.text, /待讨论（1）/);
  const filter = JSON.parse(lark.find((a) => a[1] === "+record-list")![lark.find((a) => a[1] === "+record-list")!.indexOf("--filter-json") + 1]!);
  assert.deepEqual(filter.conditions[0], ["开发", "intersects", ["ou_alex"]], "filtered by the signed-in account");
});

test("explicit capture previews in the group first, and writes only on the owner's 「确认」", async () => {
  const { secretary, sent, lark, store } = harness({ extraction: bug });
  const message = inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug Mac 上切换标签页闪退" });
  await secretary.capture(message, "bug");
  assert.equal(lark.some((args) => args[1] === "+record-batch-create"), false, "nothing written before the confirmation");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.replyTo, message.id);
  assert.match(sent[0]!.text, /📝 #\d+ 待确认 · Bug\n标题：Mac 切换标签页闪退\n等级：P1\n终端：Mac\n指派人：（未指定）\n提交人：小王/);
  assert.match(sent[0]!.text, /回复这条：「确认」/);
  assert.equal(await answerPreview(secretary, store, "今天吃啥"), false, "chatter under the preview is not an answer");
  assert.equal(await answerPreview(secretary, store), true);

  const create = lark.find((args) => args[1] === "+record-batch-create")!;
  const fields = JSON.parse(create[create.indexOf("--json") + 1]!).create_records[0];
  assert.equal(fields["状态"][0], "未解决");
  assert.deepEqual(fields["终端"], ["Mac"], "unknown platforms are dropped, known ones mapped to Bitable names");
  assert.match(fields["Bug 描述"], /^Mac 切换标签页闪退\n\n现象：偶现\n\n原话：「/);
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, /记下啦 SPB-DRY.*演练模式/);
  assert.equal(store.pendingCandidates().length, 0);
});

test("capture of a quoted message records the quoted text and reporter", async () => {
  const { secretary, store } = harness({ extraction: bug, dryRun: true });
  const message = inbound({
    mentionedUserIds: [selfId],
    text: "@大肥鱼 记一下",
    quoted: { id: "orig", fromUserId: 321n, text: "Mac 上切换标签页闪退" },
  });
  await secretary.capture(message, "auto");
  assert.equal(store.isCaptured("orig"), true, "its preview card counts: passive detection will not card it again");
  await answerPreview(secretary, store);
});

test("a probable duplicate is flagged on the preview; 「合并」 appends instead of writing a new one", async () => {
  const search = JSON.stringify({
    data: { data: [["SPB-0098", "切换标签页崩溃", ["未解决"]]], fields: ["ID", "Bug 描述", "状态"], record_id_list: ["rec098xxxxx"] },
  });
  const { secretary, sent, lark, store } = harness({ extraction: bug, duplicateOf: "SPB-0098", search, list: search });
  await secretary.capture(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug 切换标签页闪退" }), "bug");
  assert.match(sent[0]!.text, /看起来和 SPB-0098 是同一个，回「合并」/);
  await answerPreview(secretary, store, "合并");
  assert.equal(lark.some((args) => args[1] === "+record-batch-create"), false);
  assert.ok(lark.some((args) => args[1] === "+record-batch-update"), "appended to SPB-0098");
  assert.match(sent.at(-1)!.text, /已合并到 SPB-0098/);
});

test("passive detection DMs the owner and stays silent in the group", async () => {
  const { secretary, sent, store } = harness({ extraction: bug });
  await secretary.observe(inbound({ text: "Mac 版切换标签页又闪退了" }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.chat.kind, "dm");
  assert.equal(store.pendingCandidates().length, 1);
});

test("passive detection skips chatter without calling the model", async () => {
  const { secretary, sent } = harness({ extraction: { isWork: false } });
  await secretary.observe(inbound({ text: "中午吃什么" }));
  assert.equal(sent.length, 0);
});

test("owner replies resolve the latest card", async () => {
  const { secretary, sent, store, lark } = harness({ extraction: bug });
  await secretary.observe(inbound({ text: "Mac 版切换标签页又闪退了" }));
  assert.equal(await secretary.handleOwnerDm("2"), true);
  const create = lark.find((args) => args[1] === "+record-batch-create")!;
  assert.ok(create.includes("tblExampleTodo01"), "2 records the bug candidate as a requirement");
  assert.equal(store.pendingCandidates().length, 0);
  assert.match(sent.at(-1)!.text, /已记为需求/);
  assert.equal(await secretary.handleOwnerDm("1"), true);
  assert.match(sent.at(-1)!.text, /没有待处理/);
});

test("non-secretary owner DMs fall through to chat", async () => {
  const { secretary } = harness({ extraction: bug });
  assert.equal(await secretary.handleOwnerDm("鱼鱼你今天开心吗"), false);
});

test("card reply grammar", () => {
  assert.deepEqual(parseCardReply("1"), { cardId: undefined, action: "record" });
  assert.deepEqual(parseCardReply("#7 3"), { cardId: 7, action: "ignore" });
  assert.deepEqual(parseCardReply("12 4"), { cardId: 12, action: "merge" });
  assert.equal(parseCardReply("5"), undefined);
  assert.equal(parseCardReply("好的"), undefined);
});

test("prefilter", () => {
  assert.deepEqual(prefilter("iOS 上发图片一直失败"), ["bug"]);
  assert.deepEqual(prefilter("能不能加个夜间模式呀"), ["todo"]);
  assert.deepEqual(prefilter("哈哈哈哈哈哈"), []);
  assert.deepEqual(prefilter("闪退"), [], "too short to judge");
});

const larkIdentity = JSON.stringify({ identities: { user: { openId: "ou_current", userName: "Alex" } } });
const createFields = (lark: string[][]) => {
  const create = lark.find((args) => args[1] === "+record-batch-create")!;
  return JSON.parse(create[create.indexOf("--json") + 1]!).create_records[0];
};

test("提交人 defaults to the lark-cli account", async () => {
  const { secretary, lark, store } = harness({ extraction: bug, auth: larkIdentity });
  await secretary.capture(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug 切换标签页闪退" }), "bug");
  await answerPreview(secretary, store);
  assert.deepEqual(createFields(lark)["提交人"], [{ id: "ou_current" }]);
});

test("an explicit Sunny → 飞书 mapping wins over the current account", async () => {
  const { secretary, lark, store } = harness({ extraction: bug, auth: larkIdentity, larkUserMap: { "200": "ou_mapped" } });
  await secretary.capture(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug 切换标签页闪退" }), "bug");
  await answerPreview(secretary, store);
  assert.deepEqual(createFields(lark)["提交人"], [{ id: "ou_mapped" }]);
});

test("提交人 is left out when lark-cli cannot say who it is", async () => {
  const { secretary, lark, store } = harness({ extraction: bug });
  await secretary.capture(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug 切换标签页闪退" }), "bug");
  await answerPreview(secretary, store);
  assert.equal(createFields(lark)["提交人"], undefined);
});

test("「记录，指派人 bob」 fills the user field it names; what it cannot place is said, not guessed", async () => {
  const { secretary, sent, lark, store } = harness({ extraction: bug });
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_bob", name: "Bob", source: "auto" });
  const message = inbound({ text: "记录lark", quoted: { id: "fish", fromUserId: selfId, text: "设置页开关文字被截断" } });
  await secretary.capture(message, "auto", { people: "指派人 bob，开发 Bob，PM 小李，设计 nobody" });
  assert.match(sent[0]!.text, /指派人：bob\n/, "指派人 and 开发 are one field on bugs; Bob once");
  assert.match(sent[0]!.text, /Bug表没有「PM」这一栏\nBug表没有「设计」这一栏/);
  await answerPreview(secretary, store);
  const fields = createFields(lark);
  assert.deepEqual(fields["指派人"], [{ id: "ou_bob" }]);
  assert.equal(fields["PM"], undefined);
});

test("platforms the owner names replace the model's; platforms that never share a record get one each", async () => {
  const { secretary, sent, lark, store } = harness({ extraction: bug });
  const quoted = { id: "fish", fromUserId: selfId, text: "设置页开关文字被截断" };
  await secretary.capture(inbound({ text: "记录 iOS 安卓 Mac 后端 P0", quoted }), "auto", { platforms: ["ios", "android", "mac", "backend"], priority: "P0" });
  assert.equal(sent.length, 3, "iOS + Mac share one; Android and 后端 are their own");
  assert.match(sent[0]!.text, /等级：P0\n终端：iOS、Mac\n/, "the owner's P0 too");
  assert.match(sent[0]!.text, /按端分成 3 张单（iOS\/Mac｜Android｜后端）/);
  assert.match(sent[1]!.text, /终端：Android\n/);
  assert.match(sent[2]!.text, /Bug表没有这个端：后端/);
  assert.equal(store.pendingCandidates().length, 3);
  await answerPreview(secretary, store);
  await answerPreview(secretary, store);
  await answerPreview(secretary, store);
  const written = lark.filter((args) => args[1] === "+record-batch-create").map((args) => JSON.parse(args[args.indexOf("--json") + 1]!).create_records[0]);
  assert.deepEqual(written.map((fields) => fields["终端"]).sort(), [["Android"], ["iOS", "Mac"], undefined].sort());
  assert.ok(written.every((fields) => fields["优先级"][0] === "P0"));
});

const openBugs = (rows: [string, string, string[]][]) =>
  JSON.stringify({
    data: { data: rows.map(([id, title, platforms]) => [id, title, ["未解决"], platforms]), fields: ["ID", "Bug 描述", "状态", "终端"], record_id_list: rows.map(([id]) => `rec${id}`) },
  });

test("the same issue on another platform is not a duplicate: it is named, and written into the record", async () => {
  const list = openBugs([["SPB-0100", "切换标签页崩溃", ["Android"]], ["SPB-0098", "切标签页闪退", ["iOS"]]]);
  const { secretary, sent, lark, store } = harness({ extraction: bug, duplicateOf: ["SPB-0100", "SPB-0098"], list });
  await secretary.capture(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug Mac 切换标签页闪退" }), "bug");
  assert.match(sent[0]!.text, /看起来和 SPB-0098 是同一个/, "Mac shares its record with iOS");
  assert.match(sent[0]!.text, /其他端已经有：SPB-0100（Android）/);
  await answerPreview(secretary, store);
  assert.match(createFields(lark)["Bug 描述"], /其他端的同一问题：SPB-0100（Android）/);
});

test("an Android report of an issue recorded for iOS is a new record", async () => {
  const list = openBugs([["SPB-0098", "切标签页闪退", ["iOS", "Mac"]]]);
  const { secretary, sent } = harness({ extraction: { ...bug, platforms: ["android"] }, duplicateOf: "SPB-0098", list });
  await secretary.capture(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 记个bug 切换标签页闪退" }), "bug");
  assert.doesNotMatch(sent[0]!.text, /回「合并」/);
  assert.match(sent[0]!.text, /其他端已经有：SPB-0098（iOS\/Mac）/);
});

test("every open record is read for the check, waiting-for-acceptance ones included", async () => {
  const { secretary, lark } = harness({ extraction: bug });
  await secretary.observe(inbound({ text: "Mac 版切换标签页又闪退了" }));
  const read = lark.find((args) => args[1] === "+record-list")!;
  assert.deepEqual(JSON.parse(read[read.indexOf("--filter-json") + 1]!).conditions[0][2], ["未解决", "修复中", "验收不通过❌", "待验收"]);
  assert.equal(lark.some((args) => args[1] === "+record-search"), false, "no keyword guessing");
});

test("a second passive report of what is already carded stays quiet", async () => {
  const { secretary, sent, store } = harness({ extraction: bug, duplicateOf: "#1" });
  await secretary.observe(inbound({ id: "m1", text: "Mac 版切换标签页又闪退了" }));
  await secretary.observe(inbound({ id: "m2", text: "我这也是，Mac 切标签页就崩溃" }));
  assert.equal(store.pendingCandidates().length, 1);
  assert.equal(sent.length, 1);
});

test("editing a preview onto platforms that never share a record splits it", async () => {
  const { secretary, sent, store } = harness({ extraction: bug });
  await secretary.capture(inbound({ text: "记录" }), "auto");
  await useTool(secretary, "card_update", { card: 1, platforms: ["ios", "android"] });
  const cards = store.pendingCandidates();
  assert.deepEqual(cards.map((card) => card.platforms), [["ios"], ["android"]]);
  assert.match(sent.at(-1)!.text, /终端：Android[\s\S]*从 #1 按端分出来的/);
});

test("moving a preview to another platform re-checks what it repeats", async () => {
  const list = openBugs([["SPB-0100", "切换标签页崩溃", ["Android"]]]);
  const { secretary, sent, store } = harness({ extraction: { ...bug, platforms: ["android"] }, duplicateOf: "SPB-0100", list });
  await secretary.capture(inbound({ text: "记录" }), "auto");
  assert.equal(store.latestPendingCandidate()!.duplicateOf, "SPB-0100");
  await useTool(secretary, "card_update", { card: store.latestPendingCandidate()!.id, platforms: ["ios"] });
  const card = store.latestPendingCandidate()!;
  assert.equal(card.duplicateOf, null, "an Android record is not an iOS duplicate");
  assert.deepEqual(card.related, ["SPB-0100（Android）"]);
  assert.doesNotMatch(sent.at(-1)!.text, /回「合并」/);
});

test("a dedupe the model cannot judge does not lose the report", async () => {
  const list = openBugs([["SPB-0100", "切换标签页崩溃", ["Android"]]]);
  const { secretary, sent, store } = harness({ extraction: bug, list, dedupeFails: true });
  await secretary.capture(inbound({ text: "记录" }), "auto");
  assert.equal(store.pendingCandidates().length, 1);
  assert.match(sent[0]!.text, /待确认/);
});

test("edits answer the preview with a fresh one; switching to 需求 carries 指派人 over to 开发", async () => {
  const { secretary, sent, lark, store } = harness({ extraction: bug });
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_bob", name: "Bob", source: "auto" });
  store.bindPerson({ sunnyUid: "105249", larkOpenId: "ou_li", name: "小李", source: "auto" });
  await secretary.capture(inbound({ text: "记录，指派人 bob" }), "auto", { people: "指派人 bob" });
  assert.match(await useTool(secretary, "card_update", { card: 1, priority: "P2", platforms: ["web"], title: "输入框失焦" }), /重新出预览/);
  assert.match(sent.at(-1)!.text, /标题：输入框失焦\n等级：P2\n终端：Web\n指派人：bob/);
  await useTool(secretary, "card_update", { card: 1, kind: "todo", people: { PM: "小李" } });
  assert.match(sent.at(-1)!.text, /待确认 · 需求[\s\S]*平台：Web\n开发：bob\nPM：小李\n设计：（未指定）/);
  assert.equal(lark.some((args) => args[1] === "+record-batch-create"), false, "edits never write");
  await answerPreview(secretary, store);
  const fields = createFields(lark);
  assert.equal(fields["需求名称"], "输入框失焦");
  assert.deepEqual(fields["开发"], [{ id: "ou_bob" }]);
  assert.deepEqual(fields["PM"], [{ id: "ou_li" }]);
});

test("「取消」 drops the preview; nobody but the owner can answer it", async () => {
  const { secretary, sent, lark, store } = harness({ extraction: bug });
  await secretary.capture(inbound({ text: "记个bug 闪退" }), "bug");
  const card = store.latestPendingCandidate()!;
  assert.equal(await secretary.onThread(inbound({ fromUserId: 200n, text: "确认" }), `card:${card.id}`), false, "a teammate's 确认 is just chat");
  await answerPreview(secretary, store, "取消");
  assert.equal(store.candidate(card.id)!.status, "ignored");
  assert.match(sent.at(-1)!.text, /作废了，没写进飞书/);
  assert.equal(lark.some((args) => args[1] === "+record-batch-create"), false);
});

test("a DM card: 「2，需求」 records at once; the model's edit with confirm records in one go unless something new came up", async () => {
  const { secretary, sent, lark, store } = harness({ extraction: bug });
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_alex", name: "alex", source: "auto" });
  await secretary.observe(inbound({ text: "Mac 版切换标签页又闪退了" }));
  const card = store.latestPendingCandidate()!;
  assert.equal(store.threadForMessage("id"), `card:${card.id}`, "the DM card is linked to its Thread");
  assert.equal(await answerPreview(secretary, store, "2 ，需求"), true);
  assert.equal(store.candidate(card.id)!.status, "recorded");
  assert.ok(createFields(lark)["需求名称"], "written to the requirement table");

  await secretary.observe(inbound({ text: "Mac 版切换标签页又闪退了", id: "m2" }));
  const next = store.latestPendingCandidate()!;
  assert.equal(await answerPreview(secretary, store, "开发alex，平台 iOS，确认"), false, "more than one word is the model's to read");
  const edit = { card: next.id, kind: "todo", platforms: ["ios", "mac"], people: { 开发: "alex", 设计: "Dana" }, confirm: true };
  assert.match(await useTool(secretary, "card_update", edit), /重新出预览[\s\S]*Dana/);
  assert.equal(store.candidate(next.id)!.status, "pending", "设计 Dana did not resolve: preview again instead of writing");
  assert.match(sent.at(-1)!.text, /待确认 · 需求[\s\S]*平台：iOS、MacOS\n开发：alex/);
  assert.match(await useTool(secretary, "card_update", { card: next.id, people: { 设计: "alex" }, confirm: true }), /已写入/);
  assert.equal(store.candidate(next.id)!.status, "recorded");
  assert.match(sent.at(-1)!.text, /记下啦/);
});

test("record tools: the owner's only; a card drafted this turn cannot be confirmed in it", async () => {
  const { secretary, lark, store } = harness({ extraction: bug });
  assert.deepEqual(cardTools(secretary, inbound({ fromUserId: 200n })).tools.map((tool) => tool.spec.function.name), ["record_advance"], "a teammate may only move a record it is on");
  assert.deepEqual(cardTools(secretary, inbound({ fromUserId: 200n }), "", false).tools, [], "and nothing outside the team's chats");
  const turn = inbound({ fromUserId: ownerId, text: "这个记一下，安卓的 P0", quoted: { id: "r", fromUserId: 321n, text: "切换标签页闪退" } });
  const tools = cardTools(secretary, turn).tools;
  const run = (name: string, args: object) => tools.find((tool) => tool.spec.function.name === name)!.run(JSON.stringify(args));
  assert.match(await run("record_draft", { kind: "bug", platforms: ["android"], priority: "P0" }), /已出预览 #1/);
  assert.deepEqual(store.candidate(1)!.platforms, ["android"]);
  assert.match(await run("record_draft", { kind: "bug" }), /已经出过预览 #1/);
  assert.equal(store.pendingCandidates().length, 1);
  assert.equal(store.candidate(1)!.priority, "P0");
  assert.match(await run("card_decide", { card: 1, action: "confirm" }), /刚出的预览/);
  assert.match(await run("card_update", { card: 1, priority: "P1", confirm: true }), /重新出预览/, "confirm is dropped for a fresh card");
  assert.equal(lark.some((args) => args[1] === "+record-batch-create"), false);
  assert.equal(secretary.actedOn(turn.id), true);
  assert.match(await useTool(secretary, "card_decide", { card: 1, action: "confirm" }), /已写入/, "the next message may");
  assert.match(await useTool(secretary, "card_decide", { card: 1, action: "cancel" }), /不存在或已经处理过了/);
});

test("parseConfirmReply: one-word answers and a card's option 2 only", () => {
  assert.deepEqual(parseConfirmReply("2", "bug"), { action: "edit", kind: "todo", assignments: "", confirm: true });
  assert.deepEqual(parseConfirmReply("2 ，需求", "bug"), { action: "edit", kind: "todo", assignments: "", confirm: true });
  assert.equal(parseConfirmReply("2"), undefined, "a preview has no option 2");
  assert.equal(parseConfirmReply("平台 iOS", "bug"), undefined);
  assert.equal(parseConfirmReply("2，平台 Android，确认", "bug"), undefined);
});

test("a record is formed from the discussion around it, not the one line the owner replied to", async () => {
  // 2026-11-08, 产品讨论群: Dana reports, the fish fakes 「记好了」, Bob asks, Alex replies 「记录」 to the fish.
  const extraction = { ...bug, title: "设置页开关文字被截断", detail: "设置页开关的文字显示不全", sources: [2, 3, 5, 6], reporter: "Dana" };
  const { secretary, sent, lark, store, prompts } = harness({ extraction, larkUserMap: { "300": "ou_dana" } });
  const now = Date.now();
  const line = (id: string, speakerId: string, speakerName: string, text: string, ago: number, replyTo?: string) =>
    store.appendChat("group:555", { speakerId, speakerName, isSelf: speakerId === selfId.toString(), text, at: now - ago * 60_000, messageId: id, ...(replyTo ? { replyTo } : {}) });
  line("old", "301", "Erin", "上午的会改到三点", 60);
  line("m1", "302", "Carol", "万象城观景台要预约吗", 20);
  line("m2", "300", "Dana", "@Alex的小助手 设置页的开关文字被截断了", 19);
  line("m3", selfId.toString(), "大肥鱼", "记好了：设置页开关文字被截断，这条改给 Bob", 18, "m2");
  line("m4", "302", "Carol", "随便进", 17);
  line("m5", "30003", "Bob", "mac和iOS都截断吗？", 17);
  line("m6", "300", "Dana", "你看设置页那几个开关的文字", 16);
  const command = inbound({ id: "cmd", fromUserId: ownerId, text: "记录lark ，指派人 Dana", quoted: { id: "m3", fromUserId: selfId, text: "记好了：设置页开关文字被截断，这条改给 Bob" } });
  store.appendChat("group:555", { speakerId: ownerId.toString(), speakerName: "Alex", isSelf: false, text: command.text, at: now, messageId: "cmd", replyTo: "m3" });
  await secretary.capture(command, "auto");

  const prompt = prompts[0]!;
  assert.doesNotMatch(prompt, /上午的会/, "over half an hour before the report: not this discussion");
  assert.match(prompt, /\[#2\] Dana：@Alex的小助手 设置页[\s\S]*★\[#3\] 大肥鱼：记好了[\s\S]*\[#5\] Bob：mac和iOS都截断吗？/);
  assert.match(prompt, /## 主人的指令\n记录lark ，指派人 Dana/);
  assert.doesNotMatch(prompt.split("## 主人的指令")[0]!, /记录lark/, "the command is not part of the discussion");
  assert.match(sent[0]!.text, /提交人：小王/, "the reporter is a person from the discussion, not the fish");

  await answerPreview(secretary, store);
  const fields = createFields(lark);
  assert.deepEqual(fields["提交人"], [{ id: "ou_dana" }], "Dana raised it");
  const body = String(fields["Bug 描述"]);
  assert.match(body, /原话：「@Alex的小助手 设置页的开关文字被截断了」/);
  assert.match(body, /相关讨论：\n- Bob：mac和iOS都截断吗？\n- Dana：你看设置页那几个开关的文字/);
  assert.doesNotMatch(body, /记好了|万象城|随便进/, "the fish's claim and unrelated chat stay out");
  assert.equal(store.threadForMessage("m2"), "card:1", "replies to Dana's report land on this item");
});
