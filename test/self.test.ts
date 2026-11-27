import assert from "node:assert/strict";
import { test } from "node:test";
import { renderAbilities } from "../src/brain/abilities.ts";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { loadPersona, personaFor } from "../src/brain/prompt.ts";
import { ownerMemoryCommand, type Names } from "../src/memory/commands.ts";
import { junk } from "../src/memory/hygiene.ts";
import { extractWindow, Learner } from "../src/memory/learner.ts";
import { Store } from "../src/memory/store.ts";
import type { Scene } from "../src/memory/visibility.ts";
import type { Chat } from "../src/sunny/inbound.ts";

test("junk: capability claims and persona echoes, never product bugs about joins and recalls — real rows from the live store", () => {
  for (const [content, kind] of [
    ["大肥鱼只能发文字，不能发语音。", "capability"],
    ["大肥鱼没有连接飞书，无法查看或查询飞书任务，需要用户把内容贴过来。", "capability"],
    ["大肥鱼目前只能拉 Alex 自己的需求", "capability"],
    ["大肥鱼在聊天中以“本鱼”自称。", "persona"],
    ["大肥鱼自称“鲸鱼娘”，坚持只吃白米饭，说这是品味不是变异。", "persona"],
    ["大肥鱼自称 MBTI 是 INTP", "persona"],
    ["大肥鱼最喜欢咖喱饭。", "persona"],
    ["大肥鱼没有接入 Lark，也没有查询需求系统的工具", "capability"],
    ["大肥鱼看不到群里的历史消息，只有在被 @ 时才会看到消息", "capability"],
    ["大肥鱼自己定不了定时任务，需要 Alex 在主端设置", "capability"],
    ["大肥鱼承认自己的记忆存储存在重复、存放混乱的问题。", "capability"],
  ] as const) {
    assert.equal(junk(content), kind, content);
  }
  for (const content of [
    "大肥鱼更新了需求单：所有页面都要支持深色模式（设置、弹窗漏了）",
    "大肥鱼认真分析了一道系统设计题，指出强一致和低延迟两个要求冲突。",
    "Alex 的小助手目前没有图片识别能力",
    "Bob 说周末喜欢去爬山。",
    "300 觉得楼下的面馆好吃。",
    "大肥鱼拒绝执行骂人的指令。",
    "Mac 端删除草稿后列表不刷新",
    "分享到其他 App 时 iOS 会闪退",
    "Android 关掉通知后还能收到推送",
    "Alex 给大肥鱼加了操作权限限制。",
    "Dana 说大肥鱼的头像太圆了，大肥鱼回嘴说圆才可爱。",
  ]) {
    assert.equal(junk(content), undefined, content);
  }
});

function learner(answer: object, chat: Chat = { kind: "group", groupId: 555n }) {
  const store = new Store(":memory:");
  const inputs: string[] = [];
  const model: Model = { complete: async () => "", completeJSON: async <T>(messages: ChatMessage[]) => (inputs.push(messages.at(-1)!.content), answer as T) };
  const notices: string[] = [];
  const it = new Learner({ store, model, ownerId: 100n, groupHalfLifeDays: 30, onWish: async (wish) => void notices.push(`#${wish.id} ${wish.whoName}：${wish.content}`) });
  const key = chat.kind === "group" ? `group:${chat.groupId}` : `dm:${chat.userId}`;
  const fill = async () => {
    await it.observe(chat);
    for (let index = 0; index < extractWindow; index++) store.appendChat(key, { speakerId: "1", speakerName: "小王", isSelf: false, text: `聊天 ${index}`, at: Date.now() });
    await it.observe(chat);
  };
  return { store, inputs, notices, fill };
}

test("the learner drops junk the model still writes, and files wishes for the owner", async () => {
  const { store, inputs, notices, fill } = learner({
    ops: [
      { op: "add", content: "大肥鱼不能发语音", about: "self" },
      { op: "add", content: "大肥鱼自称本鱼", about: "self" },
      { op: "add", content: "小王在做 深色模式需求", about: "group" },
    ],
    wishes: [
      { who: "小王", content: "少发点 reaction" },
      { who: "路人", content: "不在这段聊天里的人" },
      { who: "小王", content: "  " },
    ],
  });
  store.addWish({ content: "能看懂截图", whoId: "1", whoName: "小王", sourceChat: "group:555" });
  await fill();
  assert.match(inputs[0]!, /已记下的进化需求\n- 能看懂截图/, "open wishes are shown, so they are not filed twice");
  const scene: Scene = { kind: "group", groupId: "555", speakerId: "1", presentIds: [] };
  assert.deepEqual(store.recall(scene, 10, 30).map((memory) => memory.content), ["小王在做 深色模式需求"]);
  assert.deepEqual(store.wishes().map((wish) => wish.content), ["能看懂截图", "少发点 reaction"]);
  assert.deepEqual(notices, ["#2 小王：少发点 reaction"]);
});

test("a stranger's DM is never passed on as a wish", async () => {
  const { store, inputs, notices, fill } = learner({ ops: [], wishes: [{ who: "小王", content: "多陪我聊天" }] }, { kind: "dm", userId: 1n });
  await fill();
  assert.doesNotMatch(inputs[0]!, /进化需求/);
  assert.equal(store.wishes().length, 0);
  assert.equal(notices.length, 0);
});

test("recall: keywords find the synonym the content does not say, and survive a restatement without new ones", async () => {
  const { store, fill } = learner({
    ops: [
      { op: "add", content: "Mac 端切换标签页时应用崩溃", about: "group", keywords: "闪退  crash\n卡死" },
      { op: "add", content: "午饭吃了白米饭", about: "group" },
    ],
  });
  await fill();
  const scene: Scene = { kind: "group", groupId: "555", speakerId: "1", presentIds: [] };
  const [crash] = store.related(scene, "又闪退了", 5, 30);
  assert.equal(crash?.content, "Mac 端切换标签页时应用崩溃", "闪退 is only in its keywords");
  assert.deepEqual(store.related(scene, "crash 了", 5, 30).map((memory) => memory.id), [crash!.id]);
  store.updateMemory(crash!.id, "Mac 端切换标签页崩溃已修复");
  assert.equal(store.related(scene, "闪退", 5, 30)[0]?.id, crash!.id, "keywords kept when the update brings none");
  store.updateMemory(crash!.id, "Mac 端切换标签页崩溃已修复", Date.now(), "修好了");
  assert.equal(store.related(scene, "闪退", 5, 30).length, 0, "new keywords replace the old");
  assert.doesNotMatch(store.memory(crash!.id)!.content, /闪退|修好了/, "keywords are never shown");
});

test("purge removes exactly what hygiene rejects", () => {
  const store = new Store(":memory:");
  const group = { visibility: "group" as const, subjectId: null, groupId: "555" };
  store.addMemory(group, "大肥鱼只能发文字，不能发语音。", "group:555");
  const kept = store.addMemory(group, "大肥鱼更新了需求单：所有页面都要支持深色模式", "group:555");
  assert.deepEqual(store.purgeMemories(junk).map((memory) => memory.reason), ["capability"]);
  assert.deepEqual(store.searchMemories("深色模式", 10).map((memory) => memory.id), [kept]);
});

test("persona: the shared core plus only this scene's tone", () => {
  const persona = loadPersona("persona/persona.md", 3000);
  const work = personaFor(persona, "工作群");
  assert.match(work, /^# 大肥鱼[\s\S]*## 规矩[\s\S]*## 语气：工作群\n\n- 少卖萌/);
  assert.doesNotMatch(work, /语气：闲聊群|语气：主人私聊/);
  assert.match(personaFor(persona, "主人私聊"), /贴身秘书/);
  assert.equal(personaFor("你是大肥鱼。", "工作群"), "你是大肥鱼。", "a persona without tones is unchanged");
  assert.doesNotMatch(personaFor(persona, "不存在的语气"), /## 语气/);
});

test("abilities list only what is switched on, and outrank memory", () => {
  const none = renderAbilities({ voice: false, stickers: false, reactions: false, vision: false, github: false, weekly: false, work: false });
  assert.doesNotMatch(none, /语音|看图|GitHub|查代码|周报/);
  assert.match(none, /以这份为准/);
  const all = renderAbilities({ voice: 200, stickers: true, reactions: true, vision: true, github: true, weekly: true, work: true, version: "abc1234 · 2026-11-07" });
  assert.match(all, /版本 abc1234[\s\S]*语音[\s\S]*看图[\s\S]*每周周报[\s\S]*GitHub[\s\S]*查代码/);
});

test("owner memory commands: counts, a group, a search, forget, wishes", async () => {
  const store = new Store(":memory:");
  const names: Names = { chat: (key) => (key === "group:280" ? "产品讨论群" : key), user: async (id) => (id === "7" ? "小王" : id) };
  const groups = [{ id: "280", name: "产品讨论群" }];
  const work = store.addMemory({ visibility: "group", subjectId: null, groupId: "280" }, "深色模式需求设置页漏了", "group:280");
  store.addMemory({ visibility: "person", subjectId: "7", groupId: null }, "小王是 iOS 负责人", "group:280");
  store.addMemory({ visibility: "private", subjectId: "7", groupId: null }, "小王在找工作", "dm:7");
  const ask = (text: string) => ownerMemoryCommand(text, store, names, groups);

  assert.match((await ask("记忆"))!, /一共记了 3 条：\n- 产品讨论群：2 条\n- dm:7：1 条/);
  assert.match((await ask("记忆 产品讨论群"))!, new RegExp(`#${work} \\[群·产品讨论群\\] 深色模式`));
  assert.match((await ask("记忆 iOS"))!, /\[印象·小王\] 小王是 iOS 负责人/);
  assert.match((await ask("记忆 找工作"))!, /\[私聊·小王\]/);
  assert.equal(await ask(`忘掉 #${work} #999`), `忘掉了 #${work}`);
  assert.equal(store.memory(work), undefined);
  assert.equal(await ask("忘掉 #999"), "没找到这几条记忆");

  assert.equal(await ask("进化清单"), "进化清单是空的～");
  const wish = store.addWish({ content: "少发点 reaction", whoId: "7", whoName: "小王", sourceChat: "group:280" });
  assert.match((await ask("进化清单"))!, new RegExp(`#${wish} 小王（产品讨论群）：少发点 reaction`));
  assert.equal(await ask(`进化 ${wish} 完成`), `进化 #${wish} 完成啦`);
  assert.equal(await ask(`进化 ${wish} 完成`), `没有待办的进化 #${wish}`);
  assert.equal(store.wishes("done").length, 1);
  for (const text of ["今天记忆力不错", "我的任务", "记个 bug"]) assert.equal(await ask(text), undefined, text);
});
