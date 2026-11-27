import type { Config } from "../config.ts";

const minuteMs = 60 * 1000;

/** "22:00" → minutes since midnight. */
export function parseClock(clock: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(clock);
  if (!match) throw new Error(`invalid time "${clock}", expected HH:MM`);
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Quiet hours may wrap midnight (22:00 → 09:00). */
export function inQuietHours(now: Date, quiet: { from: string; to: string }): boolean {
  const minutes = now.getHours() * 60 + now.getMinutes();
  const [from, to] = [parseClock(quiet.from), parseClock(quiet.to)];
  return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

export type GroupActivity = {
  /** When the fish last spoke here (0 = never). */
  lastSelf: number;
  /** When anyone else last spoke here (0 = never). */
  lastOther: number;
  /** Proactive turns reserved here since local midnight (includes failed sends). */
  selfToday: number;
};

/** Every gate must pass before the model is even asked. Pure. */
export function canSpeak(activity: GroupActivity, now: Date, policy: Config["proactive"], responding = false): { ok: true } | { ok: false; reason: string } {
  if (!policy.enabled) return { ok: false, reason: "disabled" };
  if (inQuietHours(now, policy.quietHours)) return { ok: false, reason: "quiet-hours" };
  if (activity.selfToday >= policy.dailyCap) return { ok: false, reason: "daily-cap" };
  if (now.getTime() - activity.lastSelf < policy.cooldownMin * minuteMs) return { ok: false, reason: "cooldown" };
  if (!responding && now.getTime() - activity.lastOther < policy.quietIfActiveMin * minuteMs) return { ok: false, reason: "conversation-active" };
  return { ok: true };
}

/** True once per day, on the first tick at or after `at` ("18:30"). */
export function isDue(now: Date, at: string, lastRunDay: string | undefined): boolean {
  const today = now.toDateString();
  return lastRunDay !== today && now.getHours() * 60 + now.getMinutes() >= parseClock(at);
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** `Fri 17:30`: due once on that weekday at or after that time. Undefined / malformed = never. */
export function isWeeklyDue(now: Date, at: string | undefined, lastRunDay: string | undefined): boolean {
  const match = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(\d{1,2}:\d{2})$/.exec(at?.trim() ?? "");
  return Boolean(match) && weekdays[now.getDay()] === match![1] && isDue(now, match![2]!, lastRunDay);
}
