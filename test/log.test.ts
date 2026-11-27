import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { logger, logLine, logToFiles } from "../src/log.ts";

test("a file a day, the IM server's lines in it too, and files past the keep window are deleted at the new day", () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-pet-log-"));
  writeFileSync(join(dir, "ds-pet-2026-11-01.log"), "old\n");
  writeFileSync(join(dir, "ds-pet-2026-11-20.log"), "recent\n");
  writeFileSync(join(dir, "bot.log"), "not ours\n");
  let now = new Date(2026, 10, 25, 23, 59);
  logToFiles(dir, 14, () => now);

  logger("test").info("before midnight", { n: 1 });
  logLine("2026-11-25T15:59:00Z  INFO im_server: from the child");
  now = new Date(2026, 10, 26, 0, 1);
  logger("test").warn("after midnight");

  assert.match(readFileSync(join(dir, "ds-pet-2026-11-25.log"), "utf8"), /INFO \[test\] before midnight n=1\n.*im_server: from the child\n$/);
  assert.match(readFileSync(join(dir, "ds-pet-2026-11-26.log"), "utf8"), /^.*WARN \[test\] after midnight\n$/);
  assert.equal(existsSync(join(dir, "ds-pet-2026-11-01.log")), false, "older than 14 days");
  assert.deepEqual(readdirSync(dir).sort(), ["bot.log", "ds-pet-2026-11-20.log", "ds-pet-2026-11-25.log", "ds-pet-2026-11-26.log"], "other files are left alone");
});
