import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { classify, seenSet, type GateContext } from "../src/gate/classify.ts";
import { Store } from "../src/memory/store.ts";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { Secretary } from "../src/secretary/secretary.ts";
import type { Directory } from "../src/sunny/directory.ts";
import type { InboundMessage } from "../src/sunny/inbound.ts";
import type { Outgoing, Sender } from "../src/sunny/sender.ts";
import { ThreadHandler } from "../src/thread/handler.ts";
import { cardThread, isStatusQuery, parseThreadId, threadRefIn, workThread } from "../src/thread/ref.ts";
import { answerPreview, groupId, inbound, ownerId, selfId, testConfig } from "./helpers.ts";

const recordList = JSON.stringify({
  data: {
    data: [["SPB-0123", "Mac 切换标签页闪退", ["未解决"]]],
    fields: ["ID", "Bug 描述", "状态"],
    record_id_list: ["rec0123abcd"],
  },
});

function harness(lark = recordList) {
  const config = testConfig();
  config.secretary.dryRun = false;
  const sent: Outgoing[] = [];
  const store = new Store(":memory:");
  const run: LarkRunner = async (args) => {
    if (args[1] === "+record-list") return lark;
    if (args[1] === "+record-batch-create") return '{"data":{"records":[{"record_id":"rec0123abcd"}]}}';
    if (args[1] === "+record-get") return recordList;
    return JSON.stringify({ data: { data: [], fields: [], record_id_list: [] } });
  };
  const base = new LarkBase(config.secretary, run);
  const sender = { send: async (outgoing: Outgoing) => (sent.push(outgoing), "sent-id") } as unknown as Sender;
  const directory = { userName: async () => "小王", groupName: () => "测试群" } as unknown as Directory;
  const threads = new ThreadHandler({ store, base, sender, directory });
  return { store, base, sender, directory, threads, sent };
}

test("Thread ids are read out of raw text", () => {
  assert.equal(threadRefIn("SPB-0123 又炸了"), "SPB-0123");
  assert.equal(threadRefIn("spb-9 什么时候修"), "SPB-0009");
  assert.equal(threadRefIn("SPT-0042 能提个需求吗"), "SPT-0042");
  assert.equal(threadRefIn("#7 怎么样了"), "card:7");
  assert.equal(threadRefIn("中午吃什么"), undefined);
  assert.equal(workThread("spb", "123"), "SPB-0123");
  assert.deepEqual(parseThreadId("SPB-0123"), { kind: "work", publicId: "SPB-0123" });
  assert.deepEqual(parseThreadId(cardThread(7)), { kind: "card", id: 7 });
  assert.equal(parseThreadId("随便"), undefined);
});

test("only questions and reports worth an answer count as status queries", () => {
  assert.equal(isStatusQuery("SPB-0123 怎么样了"), true);
  assert.equal(isStatusQuery("这个进度到哪了"), true);
  assert.equal(isStatusQuery("又复现了"), false);
});

test("the store resolves a quoted message to its Thread", () => {
  const { store } = harness();
  store.linkThreadMessage("SPB-0123", "orig", "group:555", 1_000);
  store.attachThreadEvent({
    threadId: "SPB-0123",
    messageId: "m1",
    chat: "group:555",
    speakerId: "200",
    speakerName: "小王",
    text: "又闪退了",
    at: 2_000,
  });
  assert.equal(store.threadForMessage("orig"), "SPB-0123");
  assert.equal(store.threadForMessage("m1"), "SPB-0123");
  assert.equal(store.threadForMessage("never-seen"), undefined);
  // Links carry no text, so they never show up as "the latest thing that happened".
  assert.deepEqual(
    store.recentThreadEvents("SPB-0123", 5).map((event) => event.messageId),
    ["orig", "m1"],
  );
  assert.deepEqual(store.threadsTouchedSince(0), ["SPB-0123"]);

  // Attaching the same message twice is a no-op, so a Thread never echoes itself.
  store.attachThreadEvent({ threadId: "SPB-0123", messageId: "m1", chat: "group:555", speakerId: "200", speakerName: "小王", text: "又闪退了", at: 2_000 });
  assert.equal(store.recentThreadEvents("SPB-0123", 5).length, 2);
});

test("a known Thread takes the message before the chat path gets it", () => {
  const ctx = (resolveThread?: GateContext["resolveThread"]): GateContext => ({
    selfId,
    ownerId,
    groupAllowlist: new Set([groupId.toString()]),
    startedAtMs: Date.now() - 60_000,
    staleAfterMs: 120_000,
    nowMs: Date.now(),
    seenBefore: seenSet(),
    ...(resolveThread ? { resolveThread } : {}),
  });
  const quote = {
    id: "orig",
    fromUserId: 321n,
    text: "Mac 上切换标签页闪退",
  };
  const replies = (message: InboundMessage) => message.quoted?.id === "orig";

  assert.deepEqual(
    classify(inbound({ text: "又复现了", quoted: quote }), ctx((m) => (replies(m) ? { threadId: "SPB-0123", via: "quote" } : undefined))),
    { kind: "thread", threadId: "SPB-0123", via: "quote", explicit: false },
  );
  // Naming the id is enough: no @ needed, and it is no longer "observe" (passive detection).
  assert.deepEqual(
    classify(inbound({ text: "SPB-0123 又炸了" }), ctx(() => ({ threadId: "SPB-0123", via: "ref" }))),
    { kind: "thread", threadId: "SPB-0123", via: "ref", explicit: false },
  );
  // @ keeps the reply: the Thread answers when spoken to.
  assert.equal(
    classify(inbound({ text: "@大肥鱼 SPB-0123 怎么样了", mentionedUserIds: [selfId] }), ctx(() => ({ threadId: "SPB-0123", via: "ref" })))
      .kind,
    "thread",
  );
});

test("an @ on a Thread is an explicit Thread verdict (the app hands it to the model); the allowlist outranks the Thread", () => {
  const ctx = (overrides: Partial<GateContext> = {}): GateContext => ({
    selfId,
    ownerId,
    groupAllowlist: new Set([groupId.toString()]),
    startedAtMs: Date.now() - 60_000,
    staleAfterMs: 120_000,
    nowMs: Date.now(),
    seenBefore: seenSet(),
    resolveThread: () => ({ threadId: "SPB-0123", via: "ref" }),
    ...overrides,
  });
  assert.deepEqual(
    classify(
      inbound({ fromUserId: ownerId, text: "@大肥鱼 记个bug SPB-0123 又闪退了", mentionedUserIds: [selfId] }),
      ctx(),
    ),
    { kind: "thread", threadId: "SPB-0123", via: "ref", explicit: true },
  );
  assert.deepEqual(
    classify(inbound({ text: "SPB-0123 又炸了", chat: { kind: "group", groupId: 999n } }), ctx()),
    { kind: "ignore", reason: "group-not-allowed" },
  );
  // No resolver wired (tests, older callers): behaviour is exactly what it was before.
  assert.equal(classify(inbound({ text: "SPB-0123 又炸了" }), ctx({ resolveThread: undefined })).kind, "observe");
});

test("a Thread event is collected silently when nobody asked", async () => {
  const { threads, store, sent } = harness();
  await threads.handle(inbound({ text: "又复现了", quoted: { id: "orig", fromUserId: 321n, text: "原话" } }), {
    threadId: "SPB-0123",
    via: "quote",
    explicit: false,
  });
  assert.equal(sent.length, 0, "no reply, no model call — this is the whole point");
  assert.equal(store.recentThreadEvents("SPB-0123", 5)[0]?.text, "又复现了");
});

test("asking about a Thread answers with its state and recent activity", async () => {
  const { threads, sent } = harness();
  await threads.handle(inbound({ text: "SPB-0123 怎么样了" }), { threadId: "SPB-0123", via: "ref", explicit: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /SPB-0123 Mac 切换标签页闪退/);
  assert.match(sent[0]!.text, /状态：未解决/);
  assert.match(sent[0]!.text, /小王 .*SPB-0123 怎么样了/);
});

test("a card Thread reports the candidate instead of hitting Lark", async () => {
  const { threads, store, sent } = harness();
  const id = store.addCandidate({
    kind: "bug",
    title: "切换标签页闪退",
    detail: "",
    platforms: ["mac"],
    priority: "P1",
    quote: "又闪退了",
    sourceChat: "group:555",
    sourceMessageId: "m1",
    reporterId: "200",
    reporterName: "小王",
    duplicateOf: null,
    related: [],
    attachments: [],
      assignees: {},
  });
  await threads.handle(inbound({ text: "#7 怎么样了" }), { threadId: cardThread(id), via: "ref", explicit: true });
  assert.match(sent[0]!.text, /#1 疑似Bug：切换标签页闪退/);
  assert.match(sent[0]!.text, /等 owner 确认/);
});

test("recording a bug opens its Thread on the report message", async () => {
  const { store, base, sender, directory } = harness();
  const model: Model = {
    complete: async () => "",
    completeJSON: async <T>(messages: ChatMessage[]) =>
      (messages[0]!.content.includes("同一个问题") ? { duplicateOf: null } : {
        isWork: true,
        kind: "bug",
        title: "Mac 切换标签页闪退",
        detail: "",
        platforms: ["mac"],
        priority: "P1",
        keywords: [],
      }) as T,
  };
  const secretary = new Secretary({ config: testConfig(), store, model, base, sender, directory });
  await secretary.capture(inbound({ text: "@大肥鱼 记一下", quoted: { id: "orig", fromUserId: 321n, text: "Mac 上切换标签页闪退" } }), "auto");
  await answerPreview(secretary, store);
  assert.equal(store.threadForMessage("orig"), "SPB-0123");
});

test("passive detection opens a card Thread on the report message", async () => {
  const { store, base, sender, directory } = harness();
  const model: Model = {
    complete: async () => "",
    completeJSON: async <T>() =>
      ({ isWork: true, kind: "bug", title: "切换标签页闪退", detail: "", platforms: [], priority: "P1", keywords: [] }) as T,
  };
  const secretary = new Secretary({ config: testConfig(), store, model, base, sender, directory });
  const message = inbound({ text: "Mac 版切换标签页又闪退了" });
  await secretary.observe(message);
  assert.equal(store.threadForMessage(message.id), cardThread(1));
});

test("the digest lists the Threads that moved", async () => {
  const { store, base, sender, directory, threads, sent } = harness();
  const model: Model = { complete: async () => "", completeJSON: async <T>() => ({ facts: [] }) as T };
  const secretary = new Secretary({ config: testConfig(), store, model, base, sender, directory });
  await threads.handle(inbound({ text: "又复现了" }), { threadId: "SPB-0123", via: "ref", explicit: false });
  await secretary.digest();
  assert.match(sent.at(-1)!.text, /有动静的条目：SPB-0123/);
});
