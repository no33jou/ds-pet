import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountConflict, loadConfig } from "../src/config.ts";

function write(config: object): string {
  const path = join(mkdtempSync(join(tmpdir(), "ds-pet-")), "ds-pet.json");
  writeFileSync(path, JSON.stringify(config));
  return path;
}

const minimal = { owner: { sunnyUserId: "REPLACE_WITH_YOUR_SUNNY_UID", displayName: "alex" } };

test("a missing config file says how to create it", () => {
  assert.throws(
    () => loadConfig("/nowhere/ds-pet.json"),
    /不存在。先复制一份：cp config\/ds-pet\.example\.json config\/ds-pet\.json/,
  );
});

test("the bot refuses a placeholder owner uid, and says how to get the real one", () => {
  assert.throws(() => loadConfig(write(minimal)), /填你自己（owner）在 IM 里的用户 id/);
});

test("a tool loads the config before the owner uid is known", () => {
  assert.equal(loadConfig(write(minimal), { requireOwner: false }).owner.sunnyUserId, minimal.owner.sunnyUserId);
  assert.equal(loadConfig(write({ owner: { sunnyUserId: "1234567890123", displayName: "alex" } })).owner.sunnyUserId, "1234567890123");
});

test("the bot must not be the owner's own account", () => {
  assert.match(accountConflict("10001", "10001")!, /不能和 owner 是同一个 Sunny 账号/);
  assert.match(accountConflict("10001", "10001")!, /重新登录 IM server/);
  assert.equal(accountConflict("999", "10001"), undefined, "different accounts are fine");
  assert.equal(accountConflict("10001", "REPLACE_WITH_YOUR_SUNNY_UID"), undefined, "an unset owner cannot conflict");
});
