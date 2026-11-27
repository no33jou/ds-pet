import assert from "node:assert/strict";
import { test } from "node:test";
import { canSpeak, inQuietHours, isDue } from "../src/scheduler/policy.ts";
import { testConfig } from "./helpers.ts";

const at = (hh: number, mm = 0) => new Date(2026, 9, 30, hh, mm);

test("quiet hours wrap midnight", () => {
  const quiet = { from: "22:00", to: "09:00" };
  assert.equal(inQuietHours(at(23), quiet), true);
  assert.equal(inQuietHours(at(3), quiet), true);
  assert.equal(inQuietHours(at(9), quiet), false);
  assert.equal(inQuietHours(at(21, 59), quiet), false);
  assert.equal(inQuietHours(at(13), { from: "12:00", to: "14:00" }), true);
});

test("canSpeak checks every gate", () => {
  const policy = { ...testConfig().proactive, enabled: true };
  const now = at(15);
  const idle = { lastSelf: 0, lastOther: now.getTime() - 60 * 60_000, selfToday: 0 };
  assert.deepEqual(canSpeak(idle, now, policy), { ok: true });
  assert.deepEqual(canSpeak(idle, now, { ...policy, enabled: false }), { ok: false, reason: "disabled" });
  assert.deepEqual(canSpeak(idle, at(23), policy), { ok: false, reason: "quiet-hours" });
  assert.deepEqual(canSpeak({ ...idle, selfToday: 3 }, now, policy), { ok: false, reason: "daily-cap" });
  assert.deepEqual(canSpeak({ ...idle, lastSelf: now.getTime() - 30 * 60_000 }, now, policy), { ok: false, reason: "cooldown" });
  assert.deepEqual(canSpeak({ ...idle, lastOther: now.getTime() - 60_000 }, now, policy), {
    ok: false,
    reason: "conversation-active",
  });
  assert.deepEqual(canSpeak({ ...idle, lastOther: now.getTime() }, now, policy, true), { ok: true });
  assert.deepEqual(canSpeak({ ...idle, selfToday: 3 }, now, policy, true), { ok: false, reason: "daily-cap" });
  assert.deepEqual(canSpeak(idle, at(23), policy, true), { ok: false, reason: "quiet-hours" });
  assert.deepEqual(canSpeak({ ...idle, lastSelf: now.getTime() }, now, policy, true), { ok: false, reason: "cooldown" });
});

test("digest is due once per day after its time", () => {
  assert.equal(isDue(at(18, 29), "18:30", undefined), false);
  assert.equal(isDue(at(18, 30), "18:30", undefined), true);
  assert.equal(isDue(at(20), "18:30", at(18, 30).toDateString()), false);
});
