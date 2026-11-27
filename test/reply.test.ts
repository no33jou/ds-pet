import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReply } from "../src/sunny/reply.ts";

test("one parse takes every delivery tag out of the words", () => {
  assert.deepEqual(parseReply("好嘞\n[[sticker:收到]]\n[[reaction:赞]]\n[[voice]]"), { text: "好嘞", voice: true, reaction: "赞", sticker: "收到" });
  assert.deepEqual(parseReply("[[reaction:爱心]]"), { text: "", voice: false, reaction: "爱心" });
  assert.deepEqual(parseReply("念给你听 [[VOICE]]"), { text: "念给你听", voice: true });
  assert.deepEqual(parseReply("普通的一句话"), { text: "普通的一句话", voice: false });
  assert.deepEqual(parseReply("[[voice]]"), { text: "", voice: true }, "a tag with no words speaks nothing");
});
