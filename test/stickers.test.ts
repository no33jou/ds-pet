import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStickers, parseSticker } from "../src/sunny/stickers.ts";

test("parseSticker takes the tag out of the reply", () => {
  assert.deepEqual(parseSticker("好嘞\n[[sticker:收到]]"), { name: "收到", text: "好嘞" });
  assert.deepEqual(parseSticker("[[sticker：困了]]"), { name: "困了", text: "" });
  assert.deepEqual(parseSticker("普通的一句话"), { text: "普通的一句话" });
});

test("loadStickers reads what the import wrote; no file means no stickers", () => {
  const dir = mkdtempSync(join(tmpdir(), "stickers-"));
  assert.equal(loadStickers(join(dir, "missing.json")).size, 0);
  writeFileSync(join(dir, "stickers.json"), JSON.stringify({ 收到: { id: "s1", width: 256 } }));
  assert.deepEqual(loadStickers(join(dir, "stickers.json")).get("收到"), { id: "s1", width: 256 });
});
