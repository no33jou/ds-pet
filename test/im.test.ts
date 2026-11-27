import assert from "node:assert/strict";
import { test } from "node:test";
import { Im } from "../src/sunny/im.ts";
import { fromChannel, type ChannelParams } from "../src/sunny/inbound.ts";
import { Sender } from "../src/sunny/sender.ts";

const now = 1_800_000_000_000;
const push = (meta: Record<string, string>, content = "你好"): ChannelParams => ({
  content,
  meta: { chat_id: "group:47030", message_id: "srv1", user_id: "10001", ts: String(now - 1000), kind: "text", ...meta },
});

test("a channel push becomes the InboundMessage the pet already reads", () => {
  const message = fromChannel(
    push({ mentions: "20002,1", mentions_all: "true", reply_to: "q1", reply_to_user_id: "20002", reply_to_text: "早" }),
    now,
    120_000,
  )!;
  assert.deepEqual(message.chat, { kind: "group", groupId: 47030n });
  assert.equal(message.id, "srv1");
  assert.equal(message.fromUserId, 10001n);
  assert.deepEqual(message.mentionedUserIds, [20002n, 1n]);
  assert.equal(message.mentionsAll, true);
  assert.deepEqual(message.quoted, { id: "q1", fromUserId: 20002n, text: "早" });
  assert.equal(message.replay, false);
  assert.equal(message.createdAtMs, now - 1000);
});

test("a voice push carries its transcript as text; old pushes are replays", () => {
  const voice = fromChannel(push({ chat_id: "dm:10001", kind: "voice" }, "一二三四五"), now, 120_000)!;
  assert.deepEqual(voice.chat, { kind: "dm", userId: 10001n });
  assert.equal(voice.voice, true);
  assert.equal(voice.text, "一二三四五");
  assert.equal(fromChannel(push({ ts: String(now - 121_000) }), now, 120_000)!.replay, true);
});

test("pictures, videos and files carry what the IM server listed; junk entries and empty ones drop", () => {
  const listed = JSON.stringify([
    { kind: "file", url: "https://cdn/app.log", name: "app.log", size: 2048 },
    { kind: "image", url: "https://cdn/a.png", content_type: "image/png" },
    { kind: "file", url: "file:///etc/passwd", name: "passwd" },
    { kind: "sticker", url: "https://cdn/s.png" },
    ...["http://127.0.0.1:8080/secret", "http://localhost/x", "http://192.168.1.1/", "http://[::1]/", "http://router.local/", "http://2130706433/"].map((url) => ({ kind: "file", url })),
  ]);
  const files = fromChannel(push({ kind: "file", attachments: listed }, "[文件]"), now, 120_000)!;
  assert.deepEqual(files.attachments, [
    { kind: "file", url: "https://cdn/app.log", name: "app.log", size: 2048 },
    { kind: "image", url: "https://cdn/a.png", mime: "image/png" },
    { kind: "sticker", url: "https://cdn/s.png" },
  ]);
  const sticker = fromChannel(push({ kind: "sticker", attachments: JSON.stringify([{ kind: "sticker", url: "https://cdn/s.png" }]) }, "[表情]"), now, 120_000)!;
  assert.deepEqual([sticker.text, sticker.attachments], ["[表情]", [{ kind: "sticker", url: "https://cdn/s.png" }]], "a sticker is read, with its picture");
  assert.equal(fromChannel(push({ kind: "sticker" }, "[表情]"), now, 120_000), undefined, "a sticker without a URL is not worth a turn");
  assert.equal(fromChannel(push({ kind: "image" }, "[图片]"), now, 120_000), undefined, "nothing to fetch");
  assert.equal(fromChannel(push({ kind: "file", attachments: "not json" }, "[文件]"), now, 120_000), undefined);
  assert.equal(fromChannel(push({}), now, 120_000)!.attachments, undefined);
});

test("kinds the pet does not read and malformed meta are dropped", () => {
  assert.equal(fromChannel(push({ kind: "sticker" }, "[表情]"), now, 120_000), undefined);
  assert.equal(fromChannel(push({ chat_id: "topic:1" }), now, 120_000), undefined);
  assert.equal(fromChannel(push({ user_id: "" }), now, 120_000), undefined);
});

test("the sender speaks the IM server's tool arguments", async () => {
  const calls: [string, unknown][] = [];
  const im = { call: async (name: string, args: unknown) => (calls.push([name, args]), { message_id: "x" }) } as unknown as Im;
  const sender = new Sender(im);
  await sender.send({ chat: { kind: "dm", userId: 5n }, text: "好", replyTo: "q", mention: [7n] });
  await sender.sendVoice({ kind: "group", groupId: 9n }, "念一下");
  assert.deepEqual(calls[0], ["send_message", { chat_id: "dm:5", text: "好", reply_to: "q", mention_user_ids: ["7"] }]);
  await sender.sendSticker({ kind: "dm", userId: 5n }, { id: "s1" }, "q");
  assert.deepEqual(calls[2], ["send_sticker", { chat_id: "dm:5", sticker: { id: "s1" }, reply_to: "q" }]);
  assert.deepEqual(calls[1], ["send_voice", { chat_id: "group:9", text: "念一下" }], "the IM server synthesizes; the pet sends words");
});

test("over real stdio: pushes arrive and tool errors throw", async () => {
  const pushes: ChannelParams[] = [];
  const im = await Im.start([process.execPath, "test/fixtures/fake-im-server.ts"], (params) => pushes.push(params));
  try {
    assert.deepEqual(await im.call("send_message", { text: "hi" }), { message_id: "echo:hi" });
    await assert.rejects(im.call("send_sticker", {}), /not allowed/);
    assert.equal(pushes[0]?.meta.message_id, "m1");
    assert.equal(await new Sender(im).react({ kind: "group", groupId: 9n }, "m1", "赞"), false, "a failed reaction never throws");
  } finally {
    await im.close();
  }
  await im.closed;
});

test("an IM server without the tools the pet needs fails at start, naming what is missing", async () => {
  await assert.rejects(
    Im.start([process.execPath, "test/fixtures/fake-im-server.ts", "--old"], () => {}),
    /lacks get_me, send_voice, create_sticker, react, get_users; it must provide/,
  );
});
