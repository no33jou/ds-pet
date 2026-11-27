import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { buildChatPrompt, topicOf } from "../src/brain/prompt.ts";
import { extractWindow, Learner } from "../src/memory/learner.ts";
import { ftsTokens, Store, type ChatLine } from "../src/memory/store.ts";
import type { Chat } from "../src/sunny/inbound.ts";
import { clampVisibility, isVisible, type MemoryScope, type Scene } from "../src/memory/visibility.ts";

const fixtures: (MemoryScope & { content: string })[] = [
  { visibility: "global", subjectId: null, groupId: null, content: "global" },
  { visibility: "person", subjectId: "1", groupId: null, content: "person-1" },
  { visibility: "person", subjectId: "2", groupId: null, content: "person-2" },
  { visibility: "person", subjectId: "3", groupId: null, content: "person-3" },
  { visibility: "group", subjectId: null, groupId: "A", content: "group-A" },
  { visibility: "group", subjectId: null, groupId: "B", content: "group-B" },
  { visibility: "private", subjectId: "1", groupId: null, content: "private-1" },
  { visibility: "private", subjectId: "2", groupId: null, content: "private-2" },
  { visibility: "owner", subjectId: null, groupId: null, content: "owner" },
];

const scenes: Record<string, Scene> = {
  "group A, 1 speaking, 2 present": { kind: "group", groupId: "A", speakerId: "1", presentIds: ["2"] },
  "group B, 3 speaking": { kind: "group", groupId: "B", speakerId: "3", presentIds: [] },
  "DM with 1": { kind: "dm", userId: "1", isOwner: false },
  "DM with owner 2": { kind: "dm", userId: "2", isOwner: true },
};

const expected: Record<string, string[]> = {
  "group A, 1 speaking, 2 present": ["global", "group-A", "person-1", "person-2"],
  "group B, 3 speaking": ["global", "group-B", "person-3"],
  "DM with 1": ["global", "person-1", "private-1"],
  "DM with owner 2": ["global", "owner", "person-2", "private-2"],
};

test("isVisible: groups never see other groups, DMs or owner work", () => {
  for (const [name, scene] of Object.entries(scenes)) {
    const visible = fixtures.filter((memory) => isVisible(memory, scene)).map((memory) => memory.content).sort();
    assert.deepEqual(visible, expected[name], name);
  }
});

test("SQL recall agrees with isVisible", () => {
  const store = new Store(":memory:");
  for (const memory of fixtures) store.addMemory(memory, memory.content, "test");
  for (const [name, scene] of Object.entries(scenes)) {
    const recalled = store.recall(scene, 10, 30).map((memory) => memory.content).sort();
    assert.deepEqual(recalled, expected[name], name);
  }
  store.close();
});

test("group memories decay; person memories do not", () => {
  const store = new Store(":memory:");
  const now = Date.now();
  const yearAgo = now - 365 * 24 * 60 * 60 * 1000;
  store.addMemory({ visibility: "group", subjectId: null, groupId: "A" }, "old event", "test", yearAgo);
  store.addMemory({ visibility: "person", subjectId: "1", groupId: null }, "old trait", "test", yearAgo);
  const recalled = store.recall({ kind: "group", groupId: "A", speakerId: "1", presentIds: [] }, 10, 30, now);
  assert.deepEqual(recalled.map((memory) => memory.content), ["old trait"]);
  store.close();
});

test("recall caps each visibility", () => {
  const store = new Store(":memory:");
  for (let i = 0; i < 5; i++) store.addMemory({ visibility: "global", subjectId: null, groupId: null }, `g${i}`, "test");
  assert.equal(store.recall({ kind: "dm", userId: "1", isOwner: false }, 3, 30).length, 3);
  store.close();
});

test("clampVisibility errs narrow", () => {
  const group: Scene = { kind: "group", groupId: "A", speakerId: "1", presentIds: [] };
  const dm: Scene = { kind: "dm", userId: "1", isOwner: true };
  assert.deepEqual(clampVisibility({ about: "speaker", personTrait: true }, group), { visibility: "person", subjectId: "1", groupId: null });
  assert.deepEqual(clampVisibility({ about: "speaker", personTrait: false }, group), { visibility: "group", subjectId: null, groupId: "A" });
  assert.deepEqual(clampVisibility({ about: "self", personTrait: true }, group), { visibility: "group", subjectId: null, groupId: "A" });
  // Even a "public trait" told in a DM stays private.
  assert.deepEqual(clampVisibility({ about: "speaker", personTrait: true }, dm), { visibility: "private", subjectId: "1", groupId: null });
});

test("forgetRecent only removes the recent window of one chat", () => {
  const store = new Store(":memory:");
  const scope: MemoryScope = { visibility: "global", subjectId: null, groupId: null };
  store.addMemory(scope, "old", "group:A", 1_000);
  store.addMemory(scope, "new", "group:A", 5_000);
  store.addMemory(scope, "other chat", "group:B", 5_000);
  assert.equal(store.forgetRecent("group:A", 4_000), 1);
  assert.deepEqual(store.recall({ kind: "dm", userId: "x", isOwner: false }, 10, 30).map((m) => m.content).sort(), ["old", "other chat"]);
  store.close();
});

test("chat log keeps order and reports activity", () => {
  const store = new Store(":memory:");
  store.appendChat("group:A", { speakerId: "1", speakerName: "a", isSelf: false, text: "hi", at: 1_000 });
  store.appendChat("group:A", { speakerId: "900", speakerName: "大肥鱼", isSelf: true, text: "yo", at: 2_000 });
  assert.deepEqual(store.recentChat("group:A", 10).map((line) => line.text), ["hi", "yo"]);
  const activity = store.chatActivity("group:A");
  assert.equal(activity.lastSelf, 2_000);
  assert.equal(activity.lastOther, 1_000);
  assert.equal(activity.selfSince(1_500), 1);
  store.close();
});

// MARK: relevance recall

test("ftsTokens: Chinese bigrams, whole lowercase words", () => {
  assert.equal(ftsTokens("相册闪退了 iOS17！"), "相册 册闪 闪退 退了 ios17");
  assert.equal(ftsTokens("我"), "我");
});

test("what the message mentions beats what is merely recent", () => {
  const store = new Store(":memory:");
  const group = (content: string, at: number) => store.addMemory({ visibility: "group", subjectId: null, groupId: "A" }, content, "group:A", at);
  const now = Date.now();
  group("相册闪退是 ImageCache 的锁顺序问题", now - 3 * 24 * 60 * 60 * 1000);
  for (let i = 0; i < 5; i++) group(`今天午饭吃了第 ${i} 家`, now - i * 1000);
  const scene: Scene = { kind: "group", groupId: "A", speakerId: "1", presentIds: [] };
  assert.equal(store.recall(scene, 2, 30, now, "相册又闪退了")[0]?.content, "相册闪退是 ImageCache 的锁顺序问题");
  assert.doesNotMatch(store.recall(scene, 2, 30, now, "").map((m) => m.content).join(), /相册/, "no query, recency as before");
  assert.equal(store.recall(scene, 3, 30, now, "相册").length, 3, "short of relevant ones, recent ones fill up");
  store.close();
});

test("a literal hit in another group never crosses over", () => {
  const store = new Store(":memory:");
  store.addMemory({ visibility: "group", subjectId: null, groupId: "B" }, "B 群在讨论相册闪退", "group:B");
  store.addMemory({ visibility: "private", subjectId: "9", groupId: null }, "私聊里说过相册闪退", "dm:9");
  const scene: Scene = { kind: "group", groupId: "A", speakerId: "1", presentIds: [] };
  assert.deepEqual(store.recall(scene, 8, 30, Date.now(), "相册闪退"), []);
  assert.deepEqual(store.related(scene, "相册闪退", 8, 30), []);
  store.close();
});

test("the current speaker's traits always come along", () => {
  const store = new Store(":memory:");
  store.addMemory({ visibility: "person", subjectId: "1", groupId: null }, "小王喜欢被叫王总", "group:A", 1);
  for (let i = 0; i < 3; i++) store.addMemory({ visibility: "person", subjectId: "2", groupId: null }, `小李的事 ${i}`, "group:A");
  const scene: Scene = { kind: "group", groupId: "A", speakerId: "1", presentIds: ["2"] };
  assert.equal(store.recall(scene, 1, 30, Date.now(), "小李的事")[0]?.content, "小王喜欢被叫王总");
  store.close();
});

test("updates and deletes keep the index in step", () => {
  const store = new Store(":memory:");
  const scene: Scene = { kind: "dm", userId: "1", isOwner: false };
  const id = store.addMemory({ visibility: "private", subjectId: "1", groupId: null }, "在做相册", "dm:1");
  store.updateMemory(id, "在做登录");
  assert.deepEqual(store.related(scene, "相册", 8, 30), []);
  assert.equal(store.related(scene, "登录", 8, 30)[0]?.id, id);
  store.deleteMemory(id);
  assert.deepEqual(store.related(scene, "登录", 8, 30), []);
  store.close();
});

test("an old database gains the new columns and its memories get indexed", () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-pet-migrate-"));
  const path = join(dir, "memory.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, visibility TEXT NOT NULL, subject_id TEXT, group_id TEXT,
    content TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1, source_chat TEXT NOT NULL, created_at INTEGER NOT NULL, last_recalled_at INTEGER);
    CREATE TABLE chat_log (id INTEGER PRIMARY KEY, chat TEXT NOT NULL, speaker_id TEXT NOT NULL, speaker_name TEXT NOT NULL,
    is_self INTEGER NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
    INSERT INTO memories (visibility, content, source_chat, created_at, group_id) VALUES ('group', '相册闪退要修', 'group:A', ${Date.now()}, 'A');
    INSERT INTO chat_log (chat, speaker_id, speaker_name, is_self, text, at) VALUES ('group:A', '1', 'a', 0, '老消息', 1);`);
  old.close();
  const store = new Store(path);
  assert.deepEqual(store.recentChat("group:A", 5).map((line) => [line.text, line.messageId]), [["老消息", undefined]]);
  store.appendChat("group:A", { speakerId: "1", speakerName: "a", isSelf: false, text: "新消息", at: 2, messageId: "m2", replyTo: "m1" });
  assert.deepEqual(store.recentChat("group:A", 5).at(-1), { id: 2, speakerId: "1", speakerName: "a", isSelf: false, text: "新消息", at: 2, messageId: "m2", replyTo: "m1" });
  const scene: Scene = { kind: "group", groupId: "A", speakerId: "1", presentIds: [] };
  assert.equal(store.related(scene, "闪退", 8, 30)[0]?.content, "相册闪退要修");
  store.close();
  new Store(path).close(); // reopening is a no-op
});

// MARK: windows, reconcile, summary (Hy-Memory's ideas, SQLite's storage)

function learnerFixture(answer: (input: string) => unknown) {
  const store = new Store(":memory:");
  const inputs: string[] = [];
  const model: Model = {
    complete: async () => "",
    completeJSON: async <T>(messages: ChatMessage[]) => {
      inputs.push(messages.at(-1)!.content);
      return answer(messages.at(-1)!.content) as T;
    },
  };
  const learner = new Learner({ store, model, ownerId: 100n, groupHalfLifeDays: 30 });
  const chat: Chat = { kind: "group", groupId: 555n };
  const say = (speakerId: string, speakerName: string, text: string) =>
    store.appendChat("group:555", { speakerId, speakerName, isSelf: false, text, at: Date.now() });
  return { store, learner, chat, inputs, say };
}

test("windows do not overlap and start from now, not from history", async () => {
  const { learner, chat, inputs, say } = learnerFixture(() => ({ ops: [] }));
  for (let i = 0; i < 30; i++) say("1", "小王", `旧消息 ${i}`);
  await learner.observe(chat);
  assert.equal(inputs.length, 0, "first sight sets the cursor");
  for (let i = 0; i < extractWindow - 1; i++) {
    say("1", "小王", `新消息 ${i}`);
    await learner.observe(chat);
  }
  assert.equal(inputs.length, 0, "not a full window yet");
  say("1", "小王", "第十二条");
  await learner.observe(chat);
  assert.equal(inputs.length, 1);
  assert.doesNotMatch(inputs[0]!, /旧消息/);
  assert.match(inputs[0]!, /新消息 0[\s\S]*第十二条/);
  for (let i = 0; i < extractWindow; i++) say("1", "小王", `再来 ${i}`);
  await learner.observe(chat);
  assert.equal(inputs.length, 2);
  assert.doesNotMatch(inputs[1]!, /第十二条/, "the second window starts where the first ended");
});

test("reconcile: unknown ids are dropped, visibility never moves, people only touch their own memories", async () => {
  let known: number[] = [];
  const fixture = learnerFixture(() => ({
    ops: [
      { op: "update", id: known[0], content: "深色模式：主页面已支持，设置/弹窗还漏" },
      { op: "delete", id: known[1] },
      { op: "update", id: 9999, content: "幻觉" },
      { op: "delete", id: known[2] },
      { op: "add", content: "小王负责 深色模式需求", about: "person", who: "小王", personTrait: false },
      { op: "add", content: "小王是 iOS 负责人", about: "person", who: "小王", personTrait: true },
      { op: "add", content: "新增了一名成员", about: "group" },
    ],
    summary: "· 深色模式需求：主页面全支持，设置/弹窗漏了，小王跟",
  }));
  const { store, learner, chat, inputs, say } = fixture;
  const group = { visibility: "group" as const, subjectId: null, groupId: "555" };
  known = [
    store.addMemory(group, "深色模式需求主页面支持", "group:555"),
    store.addMemory(group, "深色模式需求主页面支持了", "group:555"),
    store.addMemory({ visibility: "person", subjectId: "3", groupId: null }, "小李在做 深色模式需求", "group:555"),
  ];
  await learner.observe(chat);
  for (let i = 0; i < extractWindow; i++) say(i % 2 ? "1" : "2", i % 2 ? "小王" : "小张", `深色模式需求 设置 弹窗 讨论 ${i}`);
  await learner.observe(chat);
  assert.match(inputs[0]!, new RegExp(`#${known[0]} 深色模式需求主页面支持`), "known memories are shown with ids");

  const scene: Scene = { kind: "group", groupId: "555", speakerId: "1", presentIds: ["3"] };
  const all = store.recall(scene, 20, 30).map((memory) => `${memory.visibility}:${memory.subjectId ?? ""}:${memory.content}`);
  assert.ok(all.includes("group::深色模式：主页面已支持，设置/弹窗还漏"), "updated in place, still a group memory");
  assert.ok(!all.some((line) => line.endsWith("深色模式需求主页面支持了")), "the duplicate is gone");
  assert.ok(all.includes("person:3:小李在做 深色模式需求"), "小李 did not speak: their memory stays");
  assert.ok(all.includes("group::小王负责 深色模式需求"), "work content is not a portable trait");
  assert.ok(all.includes("person:1:小王是 iOS 负责人"), "a trait lands on the named speaker");
  assert.ok(!all.some((line) => line.includes("幻觉")));
  assert.equal(learner.summary(chat), "· 深色模式需求：主页面全支持，设置/弹窗漏了，小王跟");
  assert.equal(learner.summary({ kind: "group", groupId: 777n }), "", "a summary belongs to its own chat");
});

test("in a DM every new fact stays private to that person", async () => {
  const { store, learner, inputs } = learnerFixture(() => ({ ops: [{ op: "add", content: "在找工作", about: "person", who: "小王", personTrait: true }] }));
  const chat: Chat = { kind: "dm", userId: 1n };
  await learner.observe(chat);
  for (let i = 0; i < extractWindow; i++) store.appendChat("dm:1", { speakerId: "1", speakerName: "小王", isSelf: false, text: `${i}`, at: i });
  await learner.observe(chat);
  assert.equal(inputs.length, 1);
  assert.deepEqual(store.aboutUser("1").map((memory) => memory.visibility), ["private"]);
});

test("「别记这个」 skips whatever was waiting", async () => {
  const { learner, chat, inputs, say } = learnerFixture(() => ({ ops: [] }));
  await learner.observe(chat);
  for (let i = 0; i < extractWindow - 1; i++) say("1", "小王", `${i}`);
  learner.skip(chat);
  say("1", "小王", "x");
  await learner.observe(chat);
  assert.equal(inputs.length, 0);
});

test("a failing model skips the window instead of retrying it forever", async () => {
  const { learner, chat, inputs, say } = learnerFixture(() => {
    throw new Error("503");
  });
  await learner.observe(chat);
  for (let i = 0; i < extractWindow; i++) say("1", "小王", `${i}`);
  await learner.observe(chat);
  await learner.observe(chat);
  assert.equal(inputs.length, 1);
});

// MARK: reply chains and topics

const line = (messageId: string, text: string, replyTo?: string, speakerName = "小王"): ChatLine => ({
  speakerId: speakerName,
  speakerName,
  isSelf: speakerName === "大肥鱼",
  text,
  at: 0,
  messageId,
  ...(replyTo ? { replyTo } : {}),
});

test("topicOf follows the reply chain up and every branch down", () => {
  const lines = [
    line("a", "深色模式怎么做"),
    line("x", "中午吃啥", undefined, "小李"),
    line("b", "主页面先支持", "a", "小张"),
    line("y", "麻辣烫", "x", "小赵"),
    line("c", "弹窗也要", "a"),
    line("d", "好", "b"),
  ];
  assert.deepEqual([...topicOf(lines, "d")].sort(), ["a", "b", "c", "d"]);
  assert.deepEqual([...topicOf(lines, "y")].sort(), ["x", "y"]);
  assert.deepEqual([...topicOf(lines, "z")], ["z"], "unknown message: just itself");
  assert.deepEqual([...topicOf([line("q", "回复更早的", "gone")], "q")], ["q"], "root out of the window");
});

test("the prompt replays only the topic, keeps the rest as background, and shows who answers whom", () => {
  const recent = [
    line("a", "深色模式怎么做"),
    line("x", "中午吃啥", undefined, "小李"),
    line("f", "主页面先支持", "a", "大肥鱼"),
    line("d", "那弹窗呢", "f"),
  ];
  const messages = buildChatPrompt("persona", { where: "群「测试群」", names: new Map() }, [], recent, {
    focusId: "d",
    quoted: { name: "你自己之前说的", text: "主页面先支持" },
    summary: "· 深色模式需求：小王跟",
  });
  const system = messages[0]!.content;
  assert.match(system, /## 之前聊过\n· 深色模式需求：小王跟/);
  assert.match(system, /## 群里其他在聊的（只是背景，别接这些话）\n- 小李：中午吃啥/);
  assert.match(system, /## 正在回复\n最后那条消息是在回复 你自己之前说的：『主页面先支持』/);
  assert.deepEqual(
    messages.slice(1).map((message) => `${message.role}|${message.content}`),
    ["user|小王：深色模式怎么做", "assistant|主页面先支持", "user|小王（↩ 回复 你『主页面先支持』）：那弹窗呢"],
  );
});

test("without a reply chain the prompt is the plain replay it always was", () => {
  const recent = [line("a", "早"), line("b", "早上好", undefined, "小李")];
  const messages = buildChatPrompt("persona", { where: "群", names: new Map() }, [], recent, { focusId: "b" });
  assert.equal(messages.length, 3);
  assert.doesNotMatch(messages[0]!.content, /其他在聊的|正在回复|之前聊过/);
});

test("recall stops at the character budget, and still returns the first one", () => {
  const store = new Store(":memory:");
  const now = Date.now();
  for (let i = 0; i < 5; i++) store.addMemory({ visibility: "group", subjectId: null, groupId: "A" }, "x".repeat(100), "test", now - i);
  const scene: Scene = { kind: "group", groupId: "A", speakerId: "1", presentIds: [] };
  assert.equal(store.recall(scene, 10, 30, now, "", 300).length, 2, "2 × (100 + label) fits 300；第三条放不下");
  assert.equal(store.recall(scene, 10, 30, now, "", 100).length, 1, "always at least the best one");
  assert.equal(store.recall(scene, 10, 30, now).length, 5, "no budget, no extra cap");
  store.close();
});

test("old group news carries its age; person traits do not; a restated line is not repeated", () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const memory = (id: number, visibility: MemoryScope["visibility"], content: string, subjectId: string | null = null, days = 0) => ({
    id,
    visibility,
    subjectId,
    groupId: visibility === "group" ? "A" : null,
    content,
    weight: 1,
    createdAt: now - days * day,
  });
  const memories = [
    memory(1, "group", "Erin 定了 设置页的角标不显示", null, 20),
    memory(2, "person", "小王是 iOS 负责人", "7", 20),
    memory(3, "group", "Erin 定了 设置页的角标不显示", null, 0),
  ];
  const system = buildChatPrompt("persona", { where: "群「A」", names: new Map([["7", "小王"]]) }, memories, [])[0]!.content;
  assert.match(system, /\[这个群里的事\]（2周前） Erin 定了 设置页的角标/);
  assert.match(system, /\[对人的印象\] 小王：小王是 iOS 负责人/, "a trait keeps no age");
  assert.equal(system.match(/Erin 定了/g)?.length, 1, "the restatement is folded into the first line");
});

test("tool calls are kept per chat, clipped, newest first", () => {
  const store = new Store(":memory:");
  const first = store.addToolCall({ chat: "dm:1", messageId: "m1", tool: "lark_query", args: '{"table":"bug"}', result: "SPB-0001", ok: true, ms: 12 });
  store.addToolCall({ chat: "group:2", tool: "record_draft", args: "{}", result: "x".repeat(3000), ok: false, ms: 8.6 });
  const mine = store.toolCalls(10, "dm:1");
  assert.deepEqual(mine.map((call) => [call.id, call.tool, call.messageId, call.ok, call.ms]), [[first, "lark_query", "m1", true, 12]]);
  const all = store.toolCalls(10);
  assert.equal(all.length, 2);
  assert.equal(all[0]!.result.length, 2000, "result is a lead, not the payload");
  assert.equal(all[0]!.ok, false);
  assert.equal(all[0]!.ms, 9, "duration is rounded");
  store.close();
});
