import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import type { ChatMessage, Model } from "../src/brain/deepseek.ts";
import { Store } from "../src/memory/store.ts";
import { Attachments } from "../src/sunny/attachments.ts";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { isText, logExcerpt } from "../src/secretary/media.ts";
import { Secretary } from "../src/secretary/secretary.ts";
import type { Directory } from "../src/sunny/directory.ts";
import { chatKey, type Attachment } from "../src/sunny/inbound.ts";
import type { Outgoing, Sender } from "../src/sunny/sender.ts";
import { answerPreview, groupId, inbound, testConfig } from "./helpers.ts";

const group = { kind: "group", groupId } as const;
const shot: Attachment = { kind: "image", url: "https://cdn/crash.png" };
const logFile: Attachment = { kind: "file", url: "https://cdn/app.log", name: "app.log", size: 300 };
const sent = (id: string, attachments: Attachment[], overrides: Parameters<typeof inbound>[0] = {}) =>
  inbound({ id, text: attachments[0]!.kind === "file" ? "[文件]" : "[图片]", attachments, ...overrides });

const appLog = [
  "10:21:33.118 [Upload] start export id=8812",
  "10:21:33.200 [Upload] reading asset",
  "10:21:33.300 [Upload] asset ready",
  "10:21:33.402 [Upload] export failed: Error Domain=AVFoundationErrorDomain Code=-11800",
  "10:21:33.403 [Upload] retry 1/3",
  ...Array.from({ length: 50 }, (_, i) => `10:21:4${i % 10} [Sync] tick ${i}`),
  "10:22:10.000 [Upload] give up id=8812",
].join("\n");

test("a report picks up what its speaker sent in the two minutes before, or the file it replies to", () => {
  const held = new Attachments();
  const at = Date.parse("2026-11-07T10:00:00Z");
  held.note(sent("img1", [shot], { createdAtMs: at - 90_000 }));
  held.note(sent("log1", [logFile], { createdAtMs: at - 30_000 }));
  held.note(sent("other", [shot], { fromUserId: 201n, createdAtMs: at - 10_000 }));
  const chat = chatKey(group);
  assert.deepEqual(held.pick({ id: "t1", fromUserId: 200n }, chat, at).map((item) => item.messageId), ["img1", "log1"], "oldest first, not someone else's");
  assert.deepEqual(held.pick({ id: "t1", fromUserId: 200n }, "group:1", at), [], "another chat");
  assert.deepEqual(held.pick({ id: "t1", fromUserId: 200n }, chat, at + 60_000).map((item) => item.messageId), ["log1"], "the picture is too old now");
  assert.equal(held.pick({ id: "log1", fromUserId: 999n }, chat, at + 20 * 60_000)[0]?.name, "app.log", "a reply to the file finds it");
  held.note(sent("st1", [{ kind: "sticker", url: "https://cdn/s.png" }], { createdAtMs: at - 5_000 }));
  assert.deepEqual(held.pick({ id: "t1", fromUserId: 200n }, chat, at).map((item) => item.messageId), ["img1", "log1"], "a sticker is never a report's evidence");
  assert.deepEqual(held.pick({ id: "st1", fromUserId: 999n }, chat, at), [], "not even when replied to");
  assert.equal(held.recent(chat, at).at(-1)?.kind, "sticker", "but the chat can still look at it");
});

test("a log excerpt keeps error lines with context and marks the gaps; a quiet log gives its tail", () => {
  const { excerpt, lines } = logExcerpt(appLog);
  assert.equal(lines, 56);
  assert.match(excerpt, /^10:21:33.200 \[Upload\] reading asset\n.*\n.*export failed.*\n.*retry 1\/3\n.*tick 0\n…\n.*tick 48\n.*tick 49\n.*give up id=8812$/);
  assert.equal(logExcerpt(Array.from({ length: 100 }, (_, i) => `ok ${i}`).join("\n")).excerpt.split("\n").length, 40);
  assert.ok(isText("app.log", "", new Uint8Array([1])));
  assert.ok(!isText("photo.heic", "image/heic", new Uint8Array([0, 1])));
  assert.ok(isText("console", "", new TextEncoder().encode("plain words")), "no name, no NUL bytes");
});

function harness(options: { fail?: string[]; vision?: boolean; duplicateOf?: string } = {}) {
  const config = testConfig();
  config.secretary.dryRun = true;
  const prompts: string[] = [];
  const lark: string[][] = [];
  const fetched: string[] = [];
  const store = new Store(":memory:");
  let visionCalls = 0;
  const model: Model = {
    complete: async () => "",
    completeJSON: async <T>(messages: ChatMessage[]) => {
      if (messages[0]!.content.includes("同一个问题")) return { same: options.duplicateOf ? [options.duplicateOf] : [] } as T;
      prompts.push(messages[1]!.content);
      return { isWork: true, kind: "bug", title: "Mac 上传视频失败", detail: "发送视频后弹出上传失败", platforms: ["mac"], priority: "P0", keywords: ["上传"] } as T;
    },
  };
  const search = options.duplicateOf
    ? JSON.stringify({ data: { data: [["SPB-0098", "上传失败", ["未解决"]]], fields: ["ID", "Bug 描述", "状态"], record_id_list: ["rec98"] } })
    : JSON.stringify({ data: { data: [], fields: [] } });
  const run: LarkRunner = async (args) => {
    lark.push(args);
    if (args[1] === "status") return "{}";
    return args[1] === "+record-search" || args[1] === "+record-list" ? search : JSON.stringify({ data: { data: [], fields: [] } });
  };
  const secretary = new Secretary({
    config,
    store,
    model,
    base: new LarkBase(config.secretary, run),
    sender: { send: async () => "id" } as unknown as Sender,
    directory: { userName: async () => "小王", groupName: () => "测试群" } as unknown as Directory,
    ...(options.vision === false ? {} : { vision: { describe: async () => (visionCalls += 1, "原文：上传失败\n画面：相册页弹出报错弹窗") } }),
    fetchFile: async (url) => {
      fetched.push(url);
      if (options.fail?.includes(url)) throw new Error("404");
      return url.endsWith(".log")
        ? { bytes: new TextEncoder().encode(appLog), mime: "text/plain" }
        : { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mime: "image/png" };
    },
    mediaDir: mkdtempSync(join(tmpdir(), "ds-pet-media-")),
  });
  const uploads = () => lark.filter((args) => args[1] === "+record-upload-attachment");
  const created = () => {
    const create = lark.find((args) => args[1] === "+record-batch-create")!;
    return JSON.parse(create[create.indexOf("--json") + 1]!).create_records[0] as Record<string, unknown>;
  };
  return { secretary, prompts, lark, store, fetched, uploads, created, visionCalls: () => visionCalls };
}

function noteBoth(secretary: Secretary, at = Date.now()) {
  secretary.noteAttachments(sent("img1", [shot], { createdAtMs: at - 40_000 }));
  secretary.noteAttachments(sent("log1", [logFile], { createdAtMs: at - 20_000 }));
}

test("judging a report fetches only the picture it recognizes; the log file stays a name until a write", async () => {
  const { secretary, prompts, store, fetched, visionCalls } = harness();
  noteBoth(secretary);
  await secretary.observe(inbound({ text: "Mac 上传视频一直失败，报错了，日志在上面" }));
  assert.deepEqual(fetched, ["https://cdn/crash.png"]);
  assert.equal(visionCalls(), 1);
  assert.match(prompts[0]!, /\[截图内容 1\]\n原文：上传失败/);
  assert.match(prompts[0]!, /\[一起发来的文件：app\.log（还没打开）\]/);
  const card = store.pendingCandidates()[0]!;
  assert.ok(card.attachments[0]!.path && existsSync(card.attachments[0]!.path), "the recognized picture is on disk");
  assert.equal(card.attachments[1]!.path, undefined, "the log is not");
  assert.match(card.detail, /附件：截图\.png（4 B）、app\.log（300 B）$/);
});

test("without vision nothing is fetched to judge a report", async () => {
  const { secretary, fetched, prompts } = harness({ vision: false });
  noteBoth(secretary);
  await secretary.observe(inbound({ text: "Mac 上传视频一直失败，报错了" }));
  assert.deepEqual(fetched, []);
  assert.doesNotMatch(prompts[0]!, /截图内容/);
});

test("writing the record fetches the rest, puts the log's error lines in the body, and uploads every file", async () => {
  const { secretary, fetched, uploads, created, store } = harness();
  noteBoth(secretary);
  await secretary.capture(inbound({ text: "@大肥鱼 记个 bug 上传视频一直失败" }), "bug");
  assert.deepEqual(fetched, ["https://cdn/crash.png"], "the preview fetched only what it had to recognize");
  await answerPreview(secretary, store);
  assert.deepEqual(fetched, ["https://cdn/crash.png", "https://cdn/app.log"], "the picture once, the log only now");
  const body = String(created()["Bug 描述"]);
  assert.match(body, /日志（app\.log）：\n```\n[\s\S]*export failed[\s\S]*```\n\n附件：截图\.png/, "file logs sit before 附件");
  assert.deepEqual(uploads().map((args) => basename(args[args.indexOf("--file") + 1]!)), ["截图.png", "app.log"]);
  for (const upload of uploads()) assert.ok(upload.includes("--dry-run"));
});

test("a candidate card fetches nothing more until the owner records it; ignoring it never fetches", async () => {
  const kept = harness();
  noteBoth(kept.secretary);
  await kept.secretary.observe(inbound({ text: "Mac 上传视频一直失败，报错了" }));
  assert.deepEqual(kept.fetched, ["https://cdn/crash.png"]);
  await kept.secretary.handleOwnerDm("1");
  assert.deepEqual(kept.fetched, ["https://cdn/crash.png", "https://cdn/app.log"]);
  assert.equal(kept.uploads().length, 2);

  const dropped = harness();
  noteBoth(dropped.secretary);
  await dropped.secretary.observe(inbound({ text: "Mac 上传视频一直失败，报错了" }));
  await dropped.secretary.handleOwnerDm("3");
  assert.deepEqual(dropped.fetched, ["https://cdn/crash.png"]);
  assert.equal(dropped.uploads().length, 0);
});

test("merging into an existing record is a write too: the files go to that record", async () => {
  const { secretary, fetched, uploads } = harness({ duplicateOf: "SPB-0098" });
  noteBoth(secretary);
  await secretary.observe(inbound({ text: "Mac 上传视频一直失败，报错了" }));
  await secretary.handleOwnerDm("4");
  assert.ok(fetched.includes("https://cdn/app.log"));
  assert.deepEqual(uploads().map((args) => args[args.indexOf("--record-id") + 1]), ["rec98", "rec98"]);
});

test("on a requirement pictures go to 参考图, files to 附件", async () => {
  const { secretary, uploads, store } = harness();
  secretary.noteAttachments(sent("pair", [shot, logFile]));
  await secretary.capture(inbound({ text: "@大肥鱼 记个需求", quoted: { id: "pair", fromUserId: 200n, text: "[图片]" } }), "todo");
  await answerPreview(secretary, store);
  assert.deepEqual(uploads().map((args) => args[args.indexOf("--field-id") + 1]), ["参考图", "附件"]);
});

test("too big is never fetched; unreachable is said in the body; the record still goes through", async () => {
  const { secretary, fetched, uploads, created, store } = harness({ fail: ["https://cdn/app.log"] });
  secretary.noteAttachments(sent("big", [{ kind: "video", url: "https://cdn/screen.mov", name: "screen.mov", size: 300 << 20 }, logFile]));
  await secretary.capture(inbound({ text: "@大肥鱼 记个 bug 上传视频一直失败", quoted: { id: "big", fromUserId: 200n, text: "[文件]" } }), "bug");
  await answerPreview(secretary, store);
  assert.ok(!fetched.includes("https://cdn/screen.mov"));
  const body = String(created()["Bug 描述"]);
  assert.match(body, /没能下载：app\.log\n\n附件：screen\.mov（300\.0 MB，太大不下载）、app\.log（300 B）/);
  assert.equal(uploads().length, 0);
});

test("a file alone never starts a report, a fetch or a model call", async () => {
  const { secretary, visionCalls, prompts, fetched } = harness();
  const message = sent("img1", [shot]);
  secretary.noteAttachments(message);
  await secretary.observe(message);
  assert.equal(visionCalls(), 0);
  assert.equal(prompts.length, 0);
  assert.deepEqual(fetched, []);
});
