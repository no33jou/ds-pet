import assert from "node:assert/strict";
import type { Ocr } from "../src/brain/ocr.ts";
import { chatViewInstruction, type Vision } from "../src/brain/vision.ts";
import type { FetchFile } from "../src/secretary/media.ts";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DsPet } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { Store } from "../src/memory/store.ts";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { Secretary } from "../src/secretary/secretary.ts";
import type { Directory } from "../src/sunny/directory.ts";
import type { Outgoing, Sender } from "../src/sunny/sender.ts";
import { ThreadHandler } from "../src/thread/handler.ts";
import { groupId, inbound, ownerId, selfId, testConfig } from "./helpers.ts";
import type { ShowCard } from "../src/secretary/lookup.ts";
import { githubTool } from "../src/work/ghquery.ts";

const recordTools = ["record_draft", "card_update", "card_decide", "record_advance", "lark_board", "record_split"];

const recordList = JSON.stringify({
  data: { data: [["SPB-0123", "Mac 切换标签页闪退", ["未解决"]]], fields: ["ID", "Bug 描述", "状态"], record_id_list: ["rec0123abcd"] },
});

/** A whole fish with fake Sunny, fake Lark and a model that counts its calls. */
function fish(
  deps: { voiceFails?: boolean; fetchFile?: FetchFile; ocr?: Ocr; vision?: Vision; pool?: unknown; reply?: string; observeReactions?: boolean; watch?: (lines: string) => string | null; stickers?: string[]; persona?: string; configFile?: string; extraction?: object; turns?: { calls: [string, object][]; reply: string }[]; githubQuery?: unknown; openui?: boolean } = {},
) {
  const config = testConfig();
  if (deps.openui) config.secretary.openuiCards = true;
  if (deps.observeReactions) config.reactions = { observe: true, cooldownSec: 240 };
  // A capture test writes through the dry-run path: the fake lark-cli has no record ids to give back.
  config.secretary.dryRun = Boolean(deps.extraction);
  const store = new Store(":memory:");
  const calls: string[] = [];
  const prompts: ChatMessage[][] = [];
  const options: Parameters<Model["complete"]>[1][] = [];
  const toolResults: string[] = [];
  const sent: Outgoing[] = [];
  const reacted: { messageId: string; keyword: string }[] = [];
  const stickers: { name: string; replyTo?: string }[] = [];
  const model: Model = {
    complete: async (messages: ChatMessage[], opts) => {
      options.push(opts), calls.push(messages.at(-1)!.content), prompts.push(messages);
      // A scripted turn: the tool calls this answer makes (by call number), then its text.
      const script = deps.turns?.[calls.length - 1];
      if (!script) return deps.reply ?? "嗨～";
      for (const [name, args] of script.calls) {
        const tool = opts?.tools?.find((candidate) => candidate.spec.function.name === name);
        if (!tool) throw new Error(`tool ${name} not offered`);
        const result = await tool.run(JSON.stringify(args));
        toolResults.push(result);
        // The real model reports each run back; the store is what keeps the lead.
        opts?.onToolCall?.({ tool: name, args: JSON.stringify(args), result, ok: true, ms: 1 });
      }
      return script.reply;
    },
    completeJSON: async <T>(messages: ChatMessage[]) =>
      (messages[0]!.content.includes("围观") ? { reaction: deps.watch?.(messages[1]!.content) ?? null } : deps.extraction && messages[0]!.content.includes("研发团队的秘书") ? deps.extraction : messages[0]!.content.includes("同一个问题") ? { duplicateOf: null } : { facts: [] }) as T,
  };
  const run: LarkRunner = async (args) => {
    if (args[1] === "status") return JSON.stringify({ identities: { user: { openId: "ou_alex", userName: "Alex" } } });
    return args[1] === "+record-list" ? recordList : "{}";
  };
  const base = new LarkBase(config.secretary, run);
  const spoken: string[] = [];
  const sender = {
    send: async (outgoing: Outgoing) => (sent.push(outgoing), `sent-${sent.length}`),
    sendVoice: async (_chat: unknown, text: string) => {
      if (deps.voiceFails) throw new Error("send_voice: edge-tts produced no audible audio");
      return `voice-${spoken.push(text)}`;
    },
  } as unknown as Sender;
  const directory = { userName: async () => "小王", userNames: async () => new Map(), groupName: () => "测试群" } as unknown as Directory;
  const secretary = new Secretary({ config, store, model, base, sender, directory });
  const threads = new ThreadHandler({ store, base, sender, directory, secretary });
  const pet = new DsPet({
    config,
    selfId,
    persona: deps.persona ?? "你是大肥鱼。",
    ...(deps.configFile ? { configFile: deps.configFile } : {}),
    store,
    model,
    sender,
    directory,
    secretary,
    threads,
    ...(deps.pool ? { pool: deps.pool as never } : {}),
    ...(deps.githubQuery ? { githubQuery: deps.githubQuery as never } : {}),
    web: { baseURL: "https://api.deepseek.com", post: async () => ({}) } as never,
    ...(deps.fetchFile ? { fetchFile: deps.fetchFile } : {}),
    ...(deps.ocr ? { ocr: deps.ocr } : {}),
    ...(deps.vision ? { vision: deps.vision } : {}),
    react: async (message, keyword) => (reacted.push({ messageId: message.id, keyword }), true),
    ...(deps.stickers
      ? { stickers: { names: deps.stickers, send: async (_chat, name, replyTo) => (stickers.push({ name, ...(replyTo ? { replyTo } : {}) }), `st-${stickers.length}`) } }
      : {}),
  });
  /** Names of the tools the latest (or given) chat turn was handed. */
  const toolNames = (at = -1) => options.at(at)?.tools?.map((tool) => tool.spec.function.name) ?? [];
  return { pet, store, sent, spoken, calls, prompts, reacted, stickers, config, options, model, toolNames, secretary, toolResults };
}

test("a reply on a recorded bug lands on its Thread, not the chat model", async () => {
  const { pet, store, sent, calls } = fish();
  store.linkThreadMessage("SPB-0123", "orig", "group:555");
  await pet.onMessage(inbound({ text: "又复现了", quoted: { id: "orig", fromUserId: 321n, text: "Mac 上切换标签页闪退" } }));
  assert.equal(calls.length, 0, "no model call at all");
  assert.equal(sent.length, 0, "and no noise in the group");
  assert.equal(store.recentThreadEvents("SPB-0123", 5).at(-1)?.text, "又复现了");
});

test("an @ on a Thread is the chat model's (it holds the tools); a quiet status question still answers from the board", async () => {
  const { pet, sent, calls, toolNames } = fish();
  await pet.onMessage(inbound({ text: "@大肥鱼 SPB-0123 改成修复中吧", mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 1);
  assert.ok(toolNames().includes("record_advance"), "a teammate may move a record; the secretary checks who");
  assert.equal(toolNames().includes("record_draft"), false, "but never record");
  await pet.onMessage(inbound({ text: "SPB-0123 怎么样了" }));
  assert.equal(calls.length, 1, "no @: the Thread answers from Lark without the model");
  assert.match(sent.at(-1)!.text, /状态：未解决/);
});

test("the owner's board question: the model sends the board to the DM, the group gets a pointer", async () => {
  const turns = [{ calls: [["lark_board", { view: "mine" }]] as [string, object][], reply: "私聊发你了" }];
  const { pet, sent, toolResults } = fish({ turns });
  await pet.onMessage(inbound({ text: "@大肥鱼 我还有什么需求没完成", fromUserId: ownerId, mentionedUserIds: [selfId] }));
  assert.match(toolResults[0]!, /私聊发给主人/);
  assert.deepEqual(sent[0]!.chat, { kind: "dm", userId: ownerId }, "the list never lands in the group");
  assert.match(sent[0]!.text, /SPB-0123/);
  assert.equal(sent[1]!.chat.kind, "group");
  assert.match(sent[1]!.text, /私聊发你了/, "the group gets a pointer, not the list");
});

test("a line and then a bare @ are one ask: the model sees the line", async () => {
  const { pet, calls, prompts } = fish();
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "看看飞书的任务" }));
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "@大肥鱼 ", mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 1);
  assert.ok(prompts[0]!.some((turn) => typeof turn.content === "string" && turn.content.includes("看看飞书的任务")));
});

test("someone else asking the same thing gets chat, not the owner's board", async () => {
  const { pet, sent, calls } = fish();
  await pet.onMessage(inbound({ text: "@大肥鱼 我还有什么需求没完成", mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.chat.kind, "group", "no DM, no board for anyone but the owner");
});

test("a bare 1 in a group is chat, not a card action", async () => {
  const { pet, store, calls } = fish();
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
  await pet.onMessage(inbound({ text: "@大肥鱼 1", fromUserId: ownerId, mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 1, "the group only reads the board; writes stay in the DM");
  assert.equal(store.candidate(id)?.status, "pending");
  assert.equal(store.workItemsSince(0).length, 0);
});

test("[[sticker:收到]] sends the fish's own sticker after the words; an unknown name is dropped", async () => {
  const { pet, sent, stickers, prompts, store } = fish({ reply: "好嘞\n[[sticker:收到]]", stickers: ["收到", "困了"] });
  await pet.onMessage(inbound({ text: "@大肥鱼 帮我盯一下", mentionedUserIds: [selfId] }));
  assert.match(prompts[0]![0]!.content, /收到 \/ 困了/, "the model is told which stickers exist");
  assert.equal(sent[0]!.text, "好嘞", "the tag never reaches the group as text");
  assert.deepEqual(stickers, [{ name: "收到" }], "after words, the sticker does not quote the message again");
  assert.equal(store.recentChat(`group:${groupId}`, 1)[0]!.text, "[表情包：收到]", "the model later sees what it sent");

  const only = fish({ reply: "[[sticker:收到]]", stickers: ["收到"] });
  const message = inbound({ text: "@大肥鱼 辛苦了", mentionedUserIds: [selfId] });
  await only.pet.onMessage(message);
  assert.equal(only.sent.length, 0);
  assert.deepEqual(only.stickers, [{ name: "收到", replyTo: message.id }], "a sticker alone answers the message");

  const unknown = fish({ reply: "行\n[[sticker:不存在]]", stickers: ["收到"] });
  await unknown.pet.onMessage(inbound({ text: "@大肥鱼 hi", mentionedUserIds: [selfId] }));
  assert.equal(unknown.stickers.length, 0);
  assert.equal(unknown.sent[0]!.text, "行");

  const none = fish();
  await none.pet.onMessage(inbound({ text: "@大肥鱼 hi", mentionedUserIds: [selfId] }));
  assert.doesNotMatch(none.prompts[0]![0]!.content, /表情包/, "no stickers, no sticker section");
});

test("everything else still goes through chat", async () => {
  const { pet, sent, calls } = fish();
  await pet.onMessage(inbound({ text: "@大肥鱼 早上好", mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 1);
  assert.equal(sent[0]!.text, "嗨～");
});

test("a sticker instead of words: the tag reacts and sends nothing", async () => {
  const { pet, sent, reacted } = fish({ reply: "[[reaction:赞]]" });
  const message = inbound({ text: "@大肥鱼 今天发版了", mentionedUserIds: [selfId] });
  await pet.onMessage(message);
  assert.equal(sent.length, 0, "no text bubble for a pure reaction");
  assert.deepEqual(reacted, [{ messageId: message.id, keyword: "赞" }]);
});

test("a line plus a tag sends both, in that order", async () => {
  const { pet, sent, reacted } = fish({ reply: "厉害啊！\n[[reaction:庆祝]]" });
  const message = inbound({ text: "@大肥鱼 今天发版了", mentionedUserIds: [selfId] });
  await pet.onMessage(message);
  assert.deepEqual(reacted, [{ messageId: message.id, keyword: "庆祝" }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.text, "厉害啊！", "the tag never reaches the chat");
});

test("a group outside the allowlist gets no Thread routing either", async () => {
  const { pet, store, sent } = fish();
  store.linkThreadMessage("SPB-0123", "orig", "group:999");
  await pet.onMessage(
    inbound({ chat: { kind: "group", groupId: 999n }, text: "又复现了", quoted: { id: "orig", fromUserId: 321n, text: "原话" } }),
  );
  assert.equal(sent.length, 0);
  assert.equal(store.recentThreadEvents("SPB-0123", 5).length, 1, "only the link, no event");
});

test("a stale or replayed message never becomes a Thread event", async () => {
  const { pet, store } = fish();
  store.linkThreadMessage("SPB-0123", "orig", "group:555");
  await pet.onMessage(inbound({ text: "又复现了", replay: true, quoted: { id: "orig", fromUserId: 321n, text: "原话" } }));
  await pet.onMessage(
    inbound({ text: "又复现了", createdAtMs: Date.now() - 3_600_000, quoted: { id: "orig", fromUserId: 321n, text: "原话" } }),
  );
  assert.equal(store.recentThreadEvents("SPB-0123", 5).length, 1);
});


test("in a group nobody addressed, the model picks the sticker and the fish says nothing", async () => {
  const asked: string[] = [];
  const { pet, sent, reacted, calls } = fish({ observeReactions: true, watch: (lines) => (asked.push(lines), lines.endsWith("发版了") ? "庆祝" : null) });
  await pet.onMessage(inbound({ text: "明天的会改到十点" }));
  const message = inbound({ text: "这个 bug 终于修好了，可以发版了" });
  await pet.onMessage(message);
  assert.equal(sent.length, 0, "no words where none were asked for");
  assert.equal(calls.length, 0, "a small JSON call, not a chat turn");
  assert.deepEqual(reacted, [{ messageId: message.id, keyword: "庆祝" }]);
  assert.match(asked.at(-1)!, /小王：明天的会改到十点\n小王：这个 bug 终于修好了，可以发版了$/, "it reads the message last, with what led to it");
});

test("watching costs no call on 「嗯」 or a bare placeholder, none inside the cooldown, and drops a keyword it may not use", async () => {
  const asked: string[] = [];
  let answer: string | null = "开心";
  const { pet, sent, reacted } = fish({ observeReactions: true, watch: (lines) => (asked.push(lines), answer) });
  await pet.onMessage(inbound({ text: "嗯" }));
  await pet.onMessage(inbound({ text: "[表情]" }));
  await pet.onMessage(inbound({ text: "[图片] [图片]" }));
  assert.equal(asked.length, 0);
  await pet.onMessage(inbound({ text: "太好了，上线了" }));
  assert.equal(reacted.length, 0, "开心 is not a reaction Sunny has");
  answer = "庆祝";
  await pet.onMessage(inbound({ text: "又上线了一个" }));
  await pet.onMessage(inbound({ text: "第三个也上线了" }));
  assert.equal(reacted.length, 1);
  assert.equal(asked.length, 2, "after a reaction, the cooldown skips the model too");
  answer = null;
  assert.equal(sent.length, 0);
});

test("a message that does address the fish gets a reply, not a sticker", async () => {
  const { pet, sent, reacted } = fish({ observeReactions: true });
  await pet.onMessage(inbound({ text: "@大肥鱼 太好了终于上线了", mentionedUserIds: [selfId] }));
  assert.equal(sent.length, 1);
  assert.equal(reacted.length, 0);
});

test("观察默认关闭", async () => {
  const { pet, reacted } = fish();
  await pet.onMessage(inbound({ text: "太好啦，上线了" }));
  assert.equal(reacted.length, 0);
});

/** Just enough of a WorkPool to see what the router hands it. */
function fakePool(options: { enabled?: boolean; control?: (text: string, dm: boolean) => string | undefined } = {}) {
  const started: { task: string; messageId: string }[] = [];
  return {
    started,
    pool: {
      enabled: options.enabled ?? true,
      start: async (task: string, message: { id: string }) => void started.push({ task, messageId: message.id }),
      control: async (text: string, { dm }: { dm: boolean }) => options.control?.(text, dm),
    },
  };
}

test("@大肥鱼 work 查一下 hands the task to the pool", async () => {
  const { pool, started } = fakePool();
  const { pet, calls } = fish({ pool });
  const message = inbound({ fromUserId: ownerId, text: "@大肥鱼 work 查一下 相册为什么闪退", mentionedUserIds: [selfId] });
  await pet.onMessage(message);
  assert.deepEqual(started, [{ task: "work 查一下 相册为什么闪退", messageId: message.id }]);
  assert.equal(calls.length, 0, "the chat model is not used for a work command");
});

test("the owner can ask for work in the DM too", async () => {
  const { pool, started } = fakePool();
  const { pet } = fish({ pool });
  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "work 看下 #7 是不是重复了" }));
  assert.equal(started[0]?.task, "work 看下 #7 是不是重复了");
});

test("work 看下 SPB-0123 goes to the Worker, not to the secretary's status lookup", async () => {
  const { pool, started } = fakePool();
  const { pet, sent } = fish({ pool });
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "@大肥鱼 work 看下 SPB-0123 为什么还在闪退", mentionedUserIds: [selfId] }));
  assert.equal(started.length, 1);
  assert.equal(sent.length, 0);
});

test("asking how a record is doing is chat, not an agent run: only 「work …」 starts one", async () => {
  const { pool, started } = fakePool();
  const { pet, calls } = fish({ pool });
  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "看看 SPB-0123 怎么样了" }));
  assert.equal(started.length, 0, "no tokens spent on an agent");
  assert.equal(calls.length, 1);
});

test("with work off nothing starts: the same message is just chat", async () => {
  const { pool, started } = fakePool({ enabled: false });
  const { pet, sent, calls } = fish({ pool });
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "@大肥鱼 work 查一下 相册为什么闪退", mentionedUserIds: [selfId] }));
  assert.equal(started.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(sent.at(-1)?.text, "嗨～");
});

test("work commands and plan reviews are answered before the secretary sees them", async () => {
  const seen: [string, boolean][] = [];
  const { pool } = fakePool({ control: (text, dm) => (seen.push([text, dm]), text === "通过" ? "P1 通过" : undefined) });
  const { pet, sent, calls } = fish({ pool });
  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "通过" }));
  assert.equal(sent.at(-1)?.text, "P1 通过");
  await pet.onMessage(inbound({ text: "通过", fromUserId: 200n, chat: { kind: "dm", userId: 200n } }));
  assert.deepEqual(seen, [["通过", true]], "nobody but the owner reaches the pool");
  assert.equal(calls.length, 1, "the teammate just gets chat");
});

test("a reply puts the quoted message in the prompt, and the fish's own lines keep their ids", async () => {
  const { pet, store, prompts } = fish();
  await pet.onMessage(inbound({ id: "m1", text: "@大肥鱼 早", mentionedUserIds: [selfId] }));
  const mine = store.recentChat("group:555", 5).at(-1)!;
  assert.equal(mine.isSelf, true);
  assert.equal(mine.messageId, "sent-1", "the sent id is logged");
  assert.equal(mine.replyTo, "m1");
  await pet.onMessage(
    inbound({ id: "m2", text: "@大肥鱼 再说一遍？", mentionedUserIds: [selfId], quoted: { id: "sent-1", fromUserId: selfId, text: "嗨～" } }),
  );
  const prompt = prompts.at(-1)!;
  assert.match(prompt[0]!.content, /## 正在回复\n最后那条消息是在回复 你自己之前说的：『嗨～』/);
  assert.equal(prompt.at(-1)!.content, "小王（↩ 回复 你『嗨～』）：@大肥鱼 再说一遍？");
});

test("the owner's 进化清单 is answered from the store; a reply carries abilities and the group's tone", async () => {
  const { pet, store, sent, calls, prompts, config } = fish({ persona: "你是大肥鱼。\n\n## 语气：闲聊群\n随便聊\n\n## 语气：工作群\n先给结论" });
  store.addWish({ content: "少发点 reaction", whoId: "7", whoName: "小王", sourceChat: `group:${groupId}` });
  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "进化清单" }));
  assert.equal(calls.length, 0, "no model call");
  assert.match(sent.at(-1)!.text, /#1 小王（测试群）：少发点 reaction/);

  config.sunny.groups[0]!.tone = "工作群";
  await pet.onMessage(inbound({ text: "@大肥鱼 你会发语音吗", mentionedUserIds: [selfId] }));
  const system = prompts.at(-1)![0]!.content;
  assert.match(system, /## 你现在会的\n以这份为准/);
  assert.doesNotMatch(system, /- 语音/, "voice is not configured in this fish");
  assert.match(system, /表情回应/, "react is wired");
  assert.match(system, /^你是大肥鱼。\n\n## 语气：工作群\n先给结论/);
  assert.doesNotMatch(system, /随便聊/);
});

test("the owner switches the fish on and off in a group by command; the config file follows", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "ds-pet-groups-")), "ds-pet.json");
  const { pet, sent, calls, prompts, config } = fish({ persona: "你是大肥鱼。\n\n## 语气：闲聊群\n随便\n\n## 语气：工作群\n正经", configFile: file });
  // The file has a group the running fish does not know about: a hand edit made meanwhile.
  writeFileSync(file, JSON.stringify({ ...config, sunny: { ...config.sunny, groups: [...config.sunny.groups, { id: "42", name: "手改的群" }] } }));
  const fileGroups = () => (JSON.parse(readFileSync(file, "utf8")) as Config).sunny.groups.map((group) => `${group.id}:${group.name}:${group.tone ?? ""}`);
  const say = (text: string, fromUserId = ownerId) => pet.onMessage(inbound({ chat: { kind: "group", groupId: 777n }, fromUserId, text, mentionedUserIds: [selfId] }));

  await say("@大肥鱼 你好");
  await say("@大肥鱼 /init", 201n);
  assert.equal(sent.length, 0, "a group that is not on stays ignored, and only the owner can switch it on");

  await say("@大肥鱼 /init iOS 测试群");
  assert.equal(sent.at(-1)!.text, "本鱼在「iOS 测试群」上岗啦～");
  assert.equal(calls.length, 0, "a command, not a chat");
  assert.deepEqual(fileGroups(), [`${groupId}:测试群:`, "42:手改的群:", "777:iOS 测试群:"]);
  await say("@大肥鱼 你好");
  assert.equal(calls.length, 1, "now it answers here");

  await say("@大肥鱼 /setTone 吐槽群");
  assert.equal(sent.at(-1)!.text, "人设里没有「吐槽群」这种语气，有：闲聊群 / 工作群");
  await say("@大肥鱼 /setTone 工作群");
  assert.deepEqual(fileGroups().at(-1), "777:iOS 测试群:工作群");
  await say("@大肥鱼 你好");
  assert.match(prompts.at(-1)![0]!.content, /^你是大肥鱼。\n\n## 语气：工作群\n正经/);

  await say("@大肥鱼 /closeGroup");
  assert.match(sent.at(-1)!.text, /下班了/);
  await say("@大肥鱼 你好");
  assert.equal(calls.length, 2, "off again");
  assert.deepEqual(fileGroups(), [`${groupId}:测试群:`, "42:手改的群:"]);
  await say("@大肥鱼 /closeGroup");
  assert.equal(sent.at(-1)!.text, "本鱼还没在这个群上班，先 @我 /init");

  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "群列表" }));
  assert.match(sent.at(-1)!.text, /本鱼在 1 个群上班：\n- 测试群（\d+）· 闲聊群/);
});

test("the owner's 「记录」 is the model's call: it drafts a preview with the tool; 「确认」 on the preview writes it, no model needed", async () => {
  const extraction = { isWork: true, kind: "bug", title: "设置页开关文字被截断", detail: "", platforms: [], priority: "P1", keywords: [] };
  const turns = [{ calls: [["record_draft", { kind: "auto", platforms: ["ios", "mac"] }]] as [string, object][], reply: "[skip]" }];
  const { pet, sent, calls, toolResults } = fish({ extraction, turns });
  const report = { id: "fish-line", fromUserId: selfId, text: "设置页开关文字被截断" };
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "这个记一下，iOS 和 Mac 都有", quoted: report }));
  assert.match(toolResults[0]!, /已出预览 #1/);
  assert.equal(sent.length, 1, "the preview, and no extra words after [skip]");
  assert.match(sent[0]!.text, /📝 #1 待确认 · Bug[\s\S]*终端：iOS、Mac/);
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "确认", quoted: { id: "sent-1", fromUserId: selfId, text: sent[0]!.text } }));
  assert.match(sent[1]!.text, /记下啦 SPB-DRY：设置页开关文字被截断/);
  assert.equal(calls.length, 1, "a one-word 确认 needs no model");
});

test("a tool call is kept in tool_calls with the message that asked for it", async () => {
  const extraction = { isWork: true, kind: "bug", title: "登录页闪退", detail: "", platforms: [], priority: "P1", keywords: [] };
  const turns = [{ calls: [["record_draft", { kind: "auto" }]] as [string, object][], reply: "[skip]" }];
  const { pet, store } = fish({ extraction, turns });
  await pet.onMessage(inbound({ id: "ask-1", fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "记个 bug：登录页闪退" }));
  const [call] = store.toolCalls(5);
  assert.equal(call?.tool, "record_draft");
  assert.equal(call?.chat, `dm:${ownerId}`);
  assert.equal(call?.messageId, "ask-1", "the owner's message, not the quoted report");
  assert.equal(call?.ok, true);
  assert.match(call?.args ?? "", /auto/);
  assert.match(call?.result ?? "", /已出预览/);
});

test("a DM card answered in words: the model edits it, then records it with the owner's 「确认」; then it is chat again", async () => {
  const extraction = { isWork: true, kind: "bug", title: "不可操作项背景被置灰", detail: "", platforms: [], priority: "P0", keywords: [] };
  const turns = [
    { calls: [["card_update", { card: 1, kind: "todo", platforms: ["ios"] }]] as [string, object][], reply: "[skip]" },
    { calls: [["card_update", { card: 1, platforms: ["ios", "mac"], people: { 开发: "alex" }, confirm: true }]] as [string, object][], reply: "[skip]" },
  ];
  const { pet, store, sent, calls, secretary, prompts } = fish({ extraction, turns });
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_alex", name: "alex", source: "auto" });
  await secretary.observe(inbound({ text: "Mac 版切换标签页又闪退了" }));
  assert.match(sent[0]!.text, /#1 疑似Bug/);
  const dm = { kind: "dm", userId: ownerId } as const;
  await pet.onMessage(inbound({ chat: dm, fromUserId: ownerId, text: "2，平台 iOS", quoted: { id: "sent-1", fromUserId: selfId, text: sent[0]!.text } }));
  assert.match(prompts.at(-1)![0]!.content, /主人这条是在回 #1/);
  assert.match(sent.at(-1)!.text, /📝 #1 待确认 · 需求[\s\S]*平台：iOS/);
  await pet.onMessage(inbound({ chat: dm, fromUserId: ownerId, text: "开发alex ， 平台 iOS /Mac ，确认" }));
  assert.match(prompts.at(-1)![0]!.content, /主人这条是在回 #1/, "not a reply, but the card was just shown");
  assert.match(sent.at(-1)!.text, /记下啦 SPT-DRY/);
  assert.equal(store.candidate(1)!.status, "recorded");
  const before = sent.length;
  await pet.onMessage(inbound({ chat: dm, fromUserId: ownerId, text: "好的" }));
  assert.equal(calls.length, 3);
  assert.equal(sent.at(-1)!.text, "嗨～", "the card is done: plain chat");
  assert.equal(sent.length, before + 1);
});

test("public web queries work in all chats; local queries stay in the owner DM", async () => {
  const tasks: string[] = [];
  const { pet, config, toolNames, prompts } = fish({ pool: { enabled: true, control: async () => undefined, start: async (task: string) => { tasks.push(task); } } });
  config.query = { web: true, roots: [{ name: "my-ios-app", path: "/repo" }] };
  await pet.onMessage(inbound({ chat: { kind: "dm", userId: ownerId }, fromUserId: ownerId, text: "查一下 my-ios-app 的登录实现" }));
  assert.deepEqual(toolNames(), ["web_fetch", "web_search", "local_query", "record_draft"], "a plain query keeps only the draft tool, not the whole record set");
  assert.match(prompts.at(-1)![0]!.content, /local_query/);
  assert.equal(tasks.length, 0);
  await pet.onMessage(inbound({ chat: { kind: "dm", userId: 200n }, text: "查一下 my-ios-app" }));
  assert.deepEqual(toolNames(), ["web_fetch", "web_search"]);
  assert.match(prompts.at(-1)![0]!.content, /web_search/);
  assert.doesNotMatch(prompts.at(-1)![0]!.content, /local_query/);
  await pet.onMessage(inbound({ text: "@大肥鱼 查询代码", mentionedUserIds: [selfId] }));
  assert.deepEqual(toolNames(), ["web_fetch", "web_search", "record_advance"], "a teammate in a group may move a record it is on");
  assert.doesNotMatch(prompts.at(-1)![0]!.content, /local_query/);
  await pet.onMessage(inbound({ fromUserId: ownerId, text: "@大肥鱼 查一下今天的新闻", mentionedUserIds: [selfId] }));
  assert.deepEqual(toolNames(), ["web_fetch", "web_search", "record_draft"]);
  assert.match(prompts.at(-1)![0]!.content, /web_search/);
  assert.doesNotMatch(prompts.at(-1)![0]!.content, /local_query/);
  assert.equal(tasks.length, 0);
  await pet.onMessage(inbound({ chat: { kind: "dm", userId: ownerId }, fromUserId: ownerId, text: "记个 bug：登录页闪退" }));
  assert.deepEqual(toolNames(), ["web_fetch", "web_search", "local_query", ...recordTools], "a record turn gets the whole record set");
  await pet.onMessage(inbound({ chat: { kind: "dm", userId: ownerId }, fromUserId: ownerId, text: "在吗" }));
  assert.deepEqual(toolNames(), ["web_fetch", "web_search", "local_query", "record_draft"], "plain chat keeps only the draft tool");

  await pet.onMessage(inbound({ chat: { kind: "dm", userId: ownerId }, fromUserId: ownerId, text: "work 查一下 my-ios-app" }));
  assert.equal(tasks.length, 1);
});

test("non-work groups can chime in without @; messages and ticks share cooldown", async () => {
  const { pet, config, store, calls, sent, toolNames, prompts } = fish();
  config.proactive.enabled = true;
  config.proactive.quietHours = { from: "00:00", to: "00:00" };
  config.query = { web: true, roots: [{ name: "private", path: "/private" }] };
  const now = new Date();
  store.set("digest.lastDay", now.toDateString());
  store.set("weekly.lastDay", now.toDateString());
  await Promise.all([pet.onMessage(inbound({ text: "今天去海边了" })), pet.onMessage(inbound({ text: "天气真不错" }))]);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!, /没有人 @你/);
  assert.equal(sent.length, 1);
  assert.deepEqual(toolNames(0), ["web_fetch", "web_search"], "nobody asked: public reads only, no private code");
  assert.doesNotMatch(prompts[0]![0]!.content, /local_query/);
  await pet.tick(new Date(now.getTime() + 11 * 60_000));
  assert.equal(calls.length, 1, "scheduled turns cannot bypass the message cooldown");
  await pet.onMessage(inbound({ text: "@大肥鱼 接着聊", mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 2, "direct replies are not throttled");
});

test("work groups never chime in, including scheduled turns", async () => {
  const { pet, config, store, calls } = fish();
  config.proactive.enabled = true;
  config.proactive.quietHours = { from: "00:00", to: "00:00" };
  config.sunny.groups[0]!.tone = "工作群";
  const now = new Date();
  store.set("digest.lastDay", now.toDateString());
  store.set("weekly.lastDay", now.toDateString());
  await pet.onMessage(inbound({ text: "今天去海边了" }));
  await pet.tick(new Date(now.getTime() + 11 * 60_000));
  assert.equal(calls.length, 0);
  await pet.onMessage(inbound({ text: "@大肥鱼 查天气", mentionedUserIds: [selfId] }));
  assert.equal(calls.length, 1);
});

test("free chat looks at every message with no cooldown or quiet hours, even in a work group with proactive off", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "ds-pet-free-")), "ds-pet.json");
  const { pet, config, store, calls, sent, prompts, toolNames } = fish({ configFile: file });
  writeFileSync(file, JSON.stringify(config));
  config.query = { web: true, roots: [] };
  // shortcut: quiet all day but 23:59, so the test only proves the bypass outside that one minute.
  config.proactive.quietHours = { from: "00:00", to: "23:59" };
  config.sunny.groups[0]!.tone = "工作群";
  const now = new Date();
  store.set("digest.lastDay", now.toDateString());
  store.set("weekly.lastDay", now.toDateString());
  const owner = (text: string) => pet.onMessage(inbound({ fromUserId: ownerId, text, mentionedUserIds: [selfId] }));

  await owner("@大肥鱼 /freeChat on");
  assert.match(sent.at(-1)!.text, /开启自由聊天/);
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as Config).sunny.groups[0]!.freeChat, true);
  await pet.onMessage(inbound({ text: "今天去海边了" }));
  await pet.onMessage(inbound({ text: "天气真不错" }));
  assert.equal(calls.length, 2, "no cooldown between unasked turns");
  assert.match(prompts.at(-1)![0]!.content, /自由聊天/);
  assert.match(calls.at(-1)!, /开了自由聊天/);
  assert.ok(toolNames(1).includes("web_search"), "「小肥鱼，天气怎么样」 without an @ can still look it up");
  await pet.tick(new Date(now.getTime() + 11 * 60_000));
  assert.equal(calls.length, 2, "the tick does not wake the model in a free group");

  await owner("@大肥鱼 /freeChat off");
  assert.match(sent.at(-1)!.text, /只有 @我 才说话/);
  await pet.onMessage(inbound({ text: "有人吗" }));
  assert.equal(calls.length, 2);
});

test("a proactive skip consumes a persisted cooldown without sending text", async () => {
  const { pet, config, store, calls, sent } = fish({ reply: "[skip]" });
  config.proactive.enabled = true;
  config.proactive.quietHours = { from: "00:00", to: "00:00" };
  await pet.onMessage(inbound());
  await pet.onMessage(inbound());
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 0);
  assert.ok(Number(store.get("proactive.lastAttempt.group:555")) > 0);
});

test("the daily cap blocks unsolicited replies but not @ replies or other groups", async () => {
  const { pet, config, calls } = fish();
  config.proactive.enabled = true;
  config.proactive.quietHours = { from: "00:00", to: "00:00" };
  config.proactive.cooldownMin = 0;
  config.proactive.dailyCap = 1;
  await pet.onMessage(inbound());
  await pet.onMessage(inbound());
  assert.equal(calls.length, 1);
  await pet.onMessage(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 再说一句" }));
  assert.equal(calls.length, 2);
  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "group", groupId: 777n }, mentionedUserIds: [selfId], text: "@大肥鱼 /init 闲聊" }));
  await pet.onMessage(inbound({ chat: { kind: "group", groupId: 777n } }));
  assert.equal(calls.length, 3);
});

test("proactive reactions consume the daily cap, which resets on the next day", async () => {
  const { pet, config, store, calls, reacted } = fish({ reply: "[[reaction:赞]]" });
  config.proactive.enabled = true;
  config.proactive.quietHours = { from: "00:00", to: "00:00" };
  config.proactive.cooldownMin = 0;
  config.proactive.dailyCap = 1;
  await pet.onMessage(inbound());
  await pet.onMessage(inbound());
  assert.equal(calls.length, 1);
  assert.equal(reacted.length, 1);
  store.set("proactive.day.group:555", new Date(Date.now() - 86_400_000).toDateString());
  await pet.onMessage(inbound());
  assert.equal(calls.length, 2);
  assert.equal(reacted.length, 2);
});

test("proactive failures are cooled down; switching to work tone cancels an in-flight reply", async () => {
  const { pet, config, model, sent } = fish();
  config.proactive.enabled = true;
  config.proactive.quietHours = { from: "00:00", to: "00:00" };
  let attempts = 0;
  model.complete = async () => { attempts++; throw new Error("provider unavailable"); };
  await pet.onMessage(inbound());
  await pet.onMessage(inbound());
  assert.equal(attempts, 1);
  assert.equal(sent.length, 0);
  config.proactive.cooldownMin = 0;
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string>();
  model.complete = async () => { started.resolve(); return answer.promise; };
  const pending = pet.onMessage(inbound());
  await started.promise;
  config.sunny.groups[0]!.tone = "工作群";
  answer.resolve("嗨～");
  await pending;
  assert.equal(sent.length, 0);
});

test("one chat is answered one message at a time: the second turn sees the first reply", async () => {
  const { pet, model, sent } = fish();
  const seen: string[][] = [];
  model.complete = async (messages) => {
    seen.push(messages.map((message) => message.content));
    const asked = messages.at(-1)!.content;
    // The first answer is the slow one; unqueued, the second would overtake it.
    await new Promise((resolve) => setTimeout(resolve, asked.includes("一") ? 30 : 0));
    return `答${asked.slice(-1)}`;
  };
  await Promise.all([
    pet.onMessage(inbound({ text: "@大肥鱼 一", mentionedUserIds: [selfId] })),
    pet.onMessage(inbound({ text: "@大肥鱼 二", mentionedUserIds: [selfId] })),
    pet.onMessage(inbound({ chat: { kind: "dm", userId: 300n }, fromUserId: 300n, text: "私聊不用等群里" })),
  ]);
  assert.deepEqual(sent.filter((out) => out.chat.kind === "group").map((out) => out.text), ["答一", "答二"]);
  assert.ok(seen.find((turn) => turn.at(-1)!.endsWith("二"))!.includes("答一"), "the first reply is in the second prompt");
  assert.equal(sent[0]!.chat.kind, "dm", "another chat does not wait behind this one");
});

test("view_image: pictures and stickers cost nothing until the model chooses to look, and each is looked at once", async () => {
  const fetched: string[] = [];
  const fetchFile: FetchFile = async (url) => {
    fetched.push(url);
    if (url.includes("broken")) throw new Error("fetch 404");
    return url.includes("moving") ? { bytes: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), mime: "" } : { bytes: new Uint8Array([1, 2, 3]), mime: "image/png" };
  };
  const described: string[] = [];
  const vision: Vision = { describe: async (_bytes, mime, instruction) => (described.push(`${mime}:${instruction === chatViewInstruction}`), "画面：一条咸鱼在笑") };
  const { pet, prompts, options, toolNames } = fish({ fetchFile, vision });
  const view = (file: number) => options.at(-1)!.tools!.find((tool) => tool.spec.function.name === "view_image")!.run(JSON.stringify({ file }));

  await pet.onMessage(inbound({ fromUserId: 201n, text: "[图片]", attachments: [{ kind: "image", url: "https://cdn.example/shot.png" }, { kind: "image", url: "https://cdn.example/broken.png" }] }));
  await pet.onMessage(inbound({ fromUserId: 201n, text: "[表情]", attachments: [{ kind: "sticker", url: "https://cdn.example/fish.png" }, { kind: "sticker", url: "https://cdn.example/moving.mp4" }] }));
  assert.equal(prompts.length, 0, "a picture nobody asked about costs no model call");

  await pet.onMessage(inbound({ fromUserId: 202n, text: "@大肥鱼 他这表情啥意思", mentionedUserIds: [selfId] }));
  assert.deepEqual(fetched, [], "lazy: nothing is fetched just because the fish was asked");
  assert.equal(prompts.at(-1)!.at(-1)!.images, undefined, "no picture rides on the turn");
  assert.ok(toolNames().includes("view_image"));
  assert.equal(toolNames().includes("read_file"), false, "no OCR configured");
  assert.match(prompts.at(-1)![0]!.content, /看图：[\s\S]*view_image[\s\S]*1\. 图片（小王）；2\. 图片（小王）；3\. 表情包（小王）；4\. 表情包（小王）/);

  assert.equal(await view(3), "表情包：\n画面：一条咸鱼在笑");
  await view(3);
  assert.deepEqual(described, ["image/png:true"], "described once with the chat instruction, then cached");
  assert.match(await view(4), /动图表情/, "an animated sticker is not sent to vision");
  assert.match(await view(2), /看图失败：fetch 404/);
  assert.match(await view(9), /看图失败：没有这个编号/);
  assert.equal(described.length, 1);
});

test("without vision there is no view_image and no 看图 line", async () => {
  const { pet, prompts, toolNames } = fish({ fetchFile: async () => ({ bytes: new Uint8Array(1), mime: "image/png" }) });
  await pet.onMessage(inbound({ text: "@大肥鱼 看这个", mentionedUserIds: [selfId], attachments: [{ kind: "image", url: "https://cdn.example/off.png" }] }));
  assert.equal(toolNames().includes("view_image"), false);
  assert.doesNotMatch(prompts.at(-1)![0]!.content, /看图：/);
});

test("read_file: offered for this chat's pictures and documents, recognized once, never on a proactive turn", async () => {
  const recognized: string[] = [];
  const ocr: Ocr = async (bytes, name) => (recognized.push(`${name}:${bytes.length}`), name === "bad.pdf" ? Promise.reject(new Error("OCR 失败：加密文件")) : "第 1 行\n第 2 行");
  const { pet, options, prompts, toolNames } = fish({ ocr, fetchFile: async () => ({ bytes: new Uint8Array(7), mime: "application/pdf" }) });
  const file = (name: string, kind: "file" | "image" | "video" = "file") => ({ kind, url: `https://cdn.example/${name}`, name });
  await pet.onMessage(inbound({ text: "@大肥鱼 hi", mentionedUserIds: [selfId] }));
  assert.deepEqual(toolNames(), ["record_advance"], "nothing to read, no read_file");
  await pet.onMessage(inbound({ text: "[文件]", attachments: [file("spec.pdf"), file("app.log"), file("demo.mov", "video"), file("bad.pdf")] }));
  await pet.onMessage(inbound({ chat: { kind: "dm", userId: 300n }, fromUserId: 300n, text: "你好" }));
  assert.deepEqual(toolNames(), [], "another chat's files are not readable here");
  await pet.onMessage(inbound({ text: "@大肥鱼 文档里怎么说的", mentionedUserIds: [selfId] }));
  assert.deepEqual(toolNames(), ["read_file", "record_advance"]);
  assert.match(prompts.at(-1)![0]!.content, /read_file[\s\S]*1\. spec\.pdf（小王）；2\. bad\.pdf（小王）/, "logs and videos are not OCR material");
  assert.equal(toolNames().includes("view_image"), false, "documents are read, not viewed");
  const tool = options.at(-1)!.tools![0]!;
  assert.equal(await tool.run('{"file":1}'), "spec.pdf：\n第 1 行\n第 2 行");
  await tool.run('{"file":1}');
  assert.deepEqual(recognized, ["spec.pdf:7"], "a page is billed once");
  assert.match(await tool.run('{"file":2}'), /读取失败：OCR 失败：加密文件/);
  assert.match(await tool.run('{"file":9}'), /读取失败：没有这个编号/);
  assert.match(await tool.run("null"), /读取失败/);
});

test("voice: a voice message or a [[voice]] tag is answered aloud and logged; long, failed or switched-off answers are written", async () => {
  const dm = { kind: "dm", userId: 300n } as const;
  const ask = (text: string, voice = false) => inbound({ chat: dm, fromUserId: 300n, text, voice });
  const { pet, sent, spoken, store, config, prompts, model } = fish({ reply: "本鱼念给你听\n[[voice]]" });
  config.voice = { replyWithVoice: true, maxChars: 20 };

  await pet.onMessage(ask("念一下今天的安排"));
  assert.deepEqual(spoken, ["本鱼念给你听"], "the tag is not spoken");
  assert.equal(sent.length, 0);
  const logged = store.recentChat("dm:300", 5).at(-1)!;
  assert.deepEqual([logged.isSelf, logged.text, logged.messageId], [true, "本鱼念给你听", "voice-1"], "the spoken line is in the log, so the next turn sees it and a reply to it links");
  assert.match(prompts.at(-1)![0]!.content, /语音：[\s\S]*\[\[voice\]\][\s\S]*20 字以内/);

  model.complete = async () => "好的";
  await pet.onMessage(ask("嗯", true));
  assert.deepEqual(spoken.at(-1), "好的", "voice in, voice out, no tag needed");
  await pet.onMessage(ask("打字就行"));
  assert.deepEqual(sent.map((out) => out.text), ["好的"], "typed in, typed out");

  model.complete = async () => `${"长".repeat(21)}\n[[voice]]`;
  await pet.onMessage(ask("念长一点", true));
  assert.equal(sent.at(-1)!.text, "长".repeat(21), "too long to listen to: written, without the tag");
  assert.equal(spoken.length, 2);

  config.voice.replyWithVoice = false;
  model.complete = async () => "关着呢 [[voice]]";
  await pet.onMessage(ask("发个语音", true));
  assert.equal(sent.at(-1)!.text, "关着呢");

  const broken = fish({ reply: "说不出来", voiceFails: true });
  broken.config.voice = { replyWithVoice: true, maxChars: 200 };
  await broken.pet.onMessage(ask("在吗", true));
  assert.deepEqual(broken.sent.map((out) => out.text), ["说不出来"], "a broken voice path never costs the reply");
});

test("someone who asked gets a word when the model fails or says nothing; an overheard line does not", async () => {
  const { pet, sent, model } = fish();
  model.complete = async () => { throw new Error("Request timed out."); };
  await pet.onMessage(inbound({ id: "ask", text: "@大肥鱼 在吗", mentionedUserIds: [selfId] }));
  assert.deepEqual(sent.map((out) => [out.text, out.replyTo]), [["本鱼卡住了，等会儿再问我一次～", "ask"]]);
  model.complete = async () => "";
  await pet.onMessage(inbound({ chat: { kind: "dm", userId: 300n }, fromUserId: 300n, text: "你好" }));
  assert.equal(sent.at(-1)!.text, "本鱼卡住了，等会儿再问我一次～");
  model.complete = async () => { throw new Error("boom"); };
  await pet.onMessage(inbound({ text: "路过说一句" }));
  assert.equal(sent.length, 2);
});

test("a PR card in the owner's DM answers the message: the model's [skip] after it is swallowed, not sent", async () => {
  const workspaces = [{ name: "ios", cwd: "/repo/ios", platforms: ["ios" as const], aliases: [] }];
  const gh = async () => ({
    stdout: JSON.stringify({
      number: 1320, title: "Retry upload", url: "https://github.com/o/ios/pull/1320", state: "OPEN", isDraft: false, author: { login: "shared-bot" },
      createdAt: "2026-11-16T03:00:00Z", mergedAt: null, baseRefName: "main", headRefName: "f", reviewDecision: "APPROVED", additions: 1, deletions: 0, changedFiles: 1, body: "", statusCheckRollup: [],
    }),
    stderr: "",
  });
  const turns = [{ calls: [["github_query", { number: 1320 }]] as [string, object][], reply: "[skip]" }];
  const { pet, sent } = fish({ turns, openui: true, githubQuery: (show: ShowCard) => githubTool(() => workspaces, gh, show) });
  await pet.onMessage(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId }, text: "看下 1320" }));
  assert.equal(sent.length, 1, "the card only");
  assert.match(sent[0]!.text, /^```openui\n/);
});
