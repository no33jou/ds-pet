import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReaction, worthWatching } from "../src/sunny/reactions.ts";

test("a bare tag asks for a reaction and nothing else", () => {
  assert.deepEqual(parseReaction("[[reaction:赞]]"), { keyword: "赞", text: "" });
});

test("a tag after a line keeps the line and drops the tag", () => {
  assert.deepEqual(parseReaction("厉害啊！\n[[reaction:庆祝]]"), { keyword: "庆祝", text: "厉害啊！" });
});

test("the full-width colon works too, and no tag means no reaction", () => {
  assert.deepEqual(parseReaction("[[reaction：爱心]]"), { keyword: "爱心", text: "" });
  assert.deepEqual(parseReaction("普通的一句话"), { text: "普通的一句话" });
});

test("watching skips what cannot carry a feeling before asking the model", () => {
  assert.equal(worthWatching("这个 bug 终于修好了"), true);
  assert.equal(worthWatching("[图片] 看这个"), true, "words beside a picture are still words");
  assert.equal(worthWatching("嗯"), false);
  assert.equal(worthWatching("[表情]"), false);
  assert.equal(worthWatching(" [图片] [图片] "), false);
});
