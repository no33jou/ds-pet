import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, seenSet, workIntent, type GateContext } from "../src/gate/classify.ts";
import { parseGroupCommand } from "../src/sunny/groups.ts";
import { groupId, inbound, ownerId, selfId } from "./helpers.ts";

function context(overrides: Partial<GateContext> = {}): GateContext {
  return {
    selfId,
    ownerId,
    groupAllowlist: new Set([groupId.toString()]),
    startedAtMs: Date.now() - 60_000,
    staleAfterMs: 120_000,
    nowMs: Date.now(),
    seenBefore: seenSet(),
    ...overrides,
  };
}

test("ignores its own messages, replays, stale and duplicate ones", () => {
  assert.deepEqual(classify(inbound({ fromUserId: selfId }), context()), { kind: "ignore", reason: "self" });
  assert.deepEqual(classify(inbound({ replay: true }), context()), { kind: "ignore", reason: "replay" });
  assert.deepEqual(classify(inbound({ createdAtMs: Date.now() - 3_600_000 }), context()), { kind: "ignore", reason: "stale" });

  const ctx = context();
  const message = inbound();
  assert.equal(classify(message, ctx).kind, "observe");
  assert.deepEqual(classify(message, ctx), { kind: "ignore", reason: "duplicate" });
});

test("messages from before startup are never answered, even if fresh", () => {
  const ctx = context({ startedAtMs: Date.now() });
  assert.deepEqual(classify(inbound({ createdAtMs: Date.now() - 1_000 }), ctx), { kind: "ignore", reason: "stale" });
});

test("ignores encrypted, draft and textless messages", () => {
  assert.equal(classify(inbound({ isEncrypted: true }), context()).kind, "ignore");
  // Images and stickers carry no text, so they fall out on the empty-text check alone.
  assert.equal(classify(inbound({ text: "" }), context()).kind, "ignore");
  assert.equal(classify(inbound({ text: "   " }), context()).kind, "ignore");
});

test("a transcribed voice message goes through the normal path", () => {
  const message = inbound({ voice: true, text: "帮我看下这个闪退", mentionedUserIds: [selfId] });
  assert.equal(classify(message, context()).kind, "mention");
  assert.equal(classify(inbound({ voice: true, text: "" }), context()).kind, "ignore");
});

test("groups outside the allowlist are ignored entirely", () => {
  const verdict = classify(inbound({ chat: { kind: "group", groupId: 1n }, mentionedUserIds: [selfId] }), context());
  assert.deepEqual(verdict, { kind: "ignore", reason: "group-not-allowed" });
});

test("DMs split into owner and others", () => {
  assert.deepEqual(classify(inbound({ fromUserId: ownerId, chat: { kind: "dm", userId: ownerId } }), context()), { kind: "owner-dm" });
  assert.deepEqual(classify(inbound({ chat: { kind: "dm", userId: 200n } }), context()), { kind: "dm" });
});

test("an explicit owner work request dispatches when work is on", () => {
  const dm = { fromUserId: ownerId, chat: { kind: "dm" as const, userId: ownerId }, text: "work 看下 #7" };
  assert.deepEqual(classify(inbound(dm), context({ workEnabled: true })), { kind: "work", prompt: "work 看下 #7" });
  assert.deepEqual(classify(inbound(dm), context()), { kind: "owner-dm" }, "work off: the secretary keeps it");
  assert.deepEqual(classify(inbound({ ...dm, text: "1" }), context({ workEnabled: true })), { kind: "owner-dm" }, "card replies untouched");
  assert.deepEqual(classify(inbound({ chat: { kind: "dm", userId: 200n }, text: "work 看下 #7" }), context({ workEnabled: true })), { kind: "dm" });
});

test("@大肥鱼 is a mention; the owner's 「记个 bug」 too — the chat model holds the record tools", () => {
  assert.deepEqual(classify(inbound({ mentionedUserIds: [selfId], text: "@大肥鱼 早" }), context()), { kind: "mention" });
  assert.deepEqual(classify(inbound({ fromUserId: ownerId, mentionedUserIds: [selfId], text: "@大肥鱼 记个bug" }), context()), { kind: "mention" });
});

test("only the owner gets to write to the board — everyone else just chats", () => {
  // Same wording, same @, different sender: a teammate must not be able to file a bug.
  const fromTeammate = inbound({ fromUserId: 200n, mentionedUserIds: [selfId], text: "@大肥鱼 记个bug 闪退" });
  assert.equal(classify(fromTeammate, context()).kind, "mention");
  assert.equal(classify(fromTeammate, context({ workEnabled: true })).kind, "mention");
});

test("replying to the fish is talking to it: the owner's 「记录」 and a teammate's reply both reach the chat model, a work run still needs the @", () => {
  const quoted = { id: "m1", fromUserId: selfId, text: "记好了：设置页开关文字被截断" };
  assert.deepEqual(classify(inbound({ fromUserId: ownerId, quoted, text: "记录lark ，指派人 Dana， 开发 bob" }), context()), { kind: "mention" });
  assert.equal(classify(inbound({ fromUserId: 200n, quoted, text: "那什么时候修" }), context()).kind, "mention");
  assert.equal(classify(inbound({ fromUserId: ownerId, quoted, text: "帮我看下这个" }), context({ workEnabled: true })).kind, "mention");
  assert.equal(classify(inbound({ fromUserId: 200n, quoted: { ...quoted, fromUserId: 300n }, text: "那什么时候修" }), context()).kind, "observe", "a reply to someone else is not for the fish");
});

test("@all is an announcement, not a question to the fish", () => {
  assert.deepEqual(classify(inbound({ mentionsAll: true, text: "@所有人 下午开会" }), context()), { kind: "observe" });
});

test("seen set forgets the oldest ids beyond capacity", () => {
  const seen = seenSet(2);
  seen("a");
  seen("b");
  seen("c");
  assert.equal(seen("a"), false);
  assert.equal(seen("c"), true);
});

test("a work command only starts an agent when work is enabled and the fish is @-ed", () => {
  const enabled = { workEnabled: true };
  const ask = () => inbound({ fromUserId: ownerId, text: "@大肥鱼 work 查一下 相册为什么闪退", mentionedUserIds: [selfId] });

  assert.deepEqual(classify(ask(), context(enabled)), { kind: "work", prompt: "work 查一下 相册为什么闪退" });
  assert.equal(classify(ask(), context()).kind, "mention", "disabled: just chat");
  // no @, no work — the fish does not spawn agents behind people's backs
  assert.equal(classify(inbound({ text: "查一下这个" }), context(enabled)).kind, "observe");
  // ordinary chatter that merely contains a trigger word is not a work command
  assert.equal(
    classify(
      inbound({ fromUserId: ownerId, text: "@大肥鱼 我昨天看了一下那个电影", mentionedUserIds: [selfId] }),
      context(enabled),
    ).kind,
    "mention",
  );
});

test("work intent needs to start the sentence", () => {
  assert.equal(workIntent("work 查一下闪退"), "work 查一下闪退");
  assert.equal(workIntent("work 修复登录问题"), "work 修复登录问题");
  for (const text of ["查一下闪退", "work 状态", "work 开", "work 用 codex", "work"]) assert.equal(workIntent(text), undefined);
  assert.equal(workIntent("帮我看看这个报错"), undefined);
  assert.equal(workIntent("我昨天看了一下那个电影"), undefined);
  assert.equal(workIntent("今天天气不错"), undefined);
});

test("group commands: the owner's @ alone, whole-message only, and before the allowlist", () => {
  assert.deepEqual(parseGroupCommand("@大肥鱼 /initGroup"), { kind: "on" });
  assert.deepEqual(parseGroupCommand("@大肥鱼 /init"), { kind: "on" });
  assert.deepEqual(parseGroupCommand("@大肥鱼 /init 闲聊"), { kind: "on", name: "闲聊" });
  assert.deepEqual(parseGroupCommand("@大肥鱼 /initgroup iOS 测试群"), { kind: "on", name: "iOS 测试群" });
  assert.deepEqual(parseGroupCommand("@大肥鱼  /closeGroup"), { kind: "off" });
  assert.deepEqual(parseGroupCommand("@大肥鱼 /setTone 工作群"), { kind: "tone", tone: "工作群" });
  assert.deepEqual(parseGroupCommand("@大肥鱼 /freechat ON"), { kind: "free", on: true });
  assert.deepEqual(parseGroupCommand("@大肥鱼 /freeChat 关"), { kind: "free", on: false });
  for (const text of ["@大肥鱼 开启", "@大肥鱼 关闭", "@大肥鱼 /closeGroup 现在", "@大肥鱼 帮我 /initGroup", "@大肥鱼 /setTone", "@大肥鱼 /freeChat", "@大肥鱼 /freeChat 随便", "@大肥鱼 work 关"]) {
    assert.equal(parseGroupCommand(text), undefined, text);
  }
});

test("SunnyTeam's notices are not for the fish, even in a DM", () => {
  const notice = inbound({ fromUserId: 1n, chat: { kind: "dm", userId: 1n }, text: "**New Login.** Dear Alex的小助手, we detected a login into your account" });
  assert.deepEqual(classify(notice, context()), { kind: "ignore", reason: "system" });
});
