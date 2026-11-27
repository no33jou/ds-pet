import { capOf, poolOf, vendorOf, type AgentSpec, type Mode } from "./agent.ts";

/**
 * Which backend gets a run. Pure: the caller supplies what is installed,
 * what is busy and what is cooling down, and gets back one route or the reason there is none.
 * No scoring — the order is the owner's, and every skip is named so the choice can be explained.
 */
export type RouteQuery = {
  /** In preference order: the run's previous agent first (sticky), then the lane's list. */
  candidates: string[];
  agents: AgentSpec[];
  mode: Mode;
  /** Absent: the agent runs with whatever model it defaults to. */
  tier?: string;
  installed: (spec: AgentSpec) => boolean;
  /** Runs in flight per pool. */
  busy: ReadonlyMap<string, number>;
  /** Pool → when its cooldown ends (ms). */
  cooling: ReadonlyMap<string, number>;
  now: number;
  /** Agents this run already failed over from; never tried again. */
  tried?: string[];
  /** A review must not go to the vendor that wrote the code. */
  avoidVendor?: string;
};

export type Skip = { agent: string; why: string; /** Still worth waiting for. */ temporary: boolean };
export type Route = { agent?: AgentSpec; skipped: Skip[] };

const clock = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function pick(query: RouteQuery): Route {
  const skipped: Skip[] = [];
  const skip = (agent: string, why: string, temporary = false) => void skipped.push({ agent, why, temporary });
  for (const name of [...new Set(query.candidates)]) {
    const spec = query.agents.find((agent) => agent.name === name);
    if (!spec) skip(name, "不在配置里");
    else if (query.tried?.includes(name)) skip(name, "试过了");
    else if (query.mode === "write" && !spec.write) skip(name, "没有 write 模板");
    else if (query.tier && !spec.tiers?.[query.tier]) skip(name, `没有 ${query.tier} 档`);
    else if (query.avoidVendor && vendorOf(spec) === query.avoidVendor) skip(name, "和执行者同厂商");
    else if (!query.installed(spec)) skip(name, "没装");
    else if ((query.cooling.get(poolOf(spec)) ?? 0) > query.now) skip(name, `冷却到 ${clock(query.cooling.get(poolOf(spec))!)}`, true);
    else if ((query.busy.get(poolOf(spec)) ?? 0) >= capOf(spec)) skip(name, "满了", true);
    else return { agent: spec, skipped };
  }
  return { skipped };
}

/** Whether a run with no route now may still get one later (a pool frees up or cools off). */
export const worthWaiting = (route: Route) => route.skipped.some((skip) => skip.temporary);

/** 「claude 冷却到 15:40、agy 没装」 — why the first choices were passed over. */
export const explain = (skipped: Skip[]) => skipped.map((skip) => `${skip.agent} ${skip.why}`).join("、");

/**
 * Why a run failed decides what happens next: `quota` and `auth` take the whole pool out and move
 * the run to the next backend; `transient` retries the same one; `task` is the task's own fault,
 * and another model would only burn more quota on it.
 */
export type Failure = "quota" | "auth" | "transient" | "task";

const quota = /rate.?limit|usage limit|limit reached|quota|too many requests|\b429\b|insufficient balance|额度|限流/i;
const auth = /failed to authenticate|unauthori[sz]ed|\b401\b|\b403\b|not logged in|invalid api key|please (run )?\S* ?login/i;
const transient = /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|fetch failed|overloaded|\b5\d\d\b/i;

export function classifyFailure(output: string, spec: Pick<AgentSpec, "quotaPattern">): Failure {
  if (quota.test(output) || (spec.quotaPattern && new RegExp(spec.quotaPattern, "i").test(output))) return "quota";
  if (auth.test(output)) return "auth";
  if (transient.test(output)) return "transient";
  return "task";
}

const minute = 60_000;
export const defaultCooldownMs = 30 * minute;
const maxCooldownMs = 24 * 60 * minute;

/**
 * When a rate-limited pool may be used again: the reset the CLI names (「try again in 20 minutes」,
 * 「resets 3pm」), else half an hour.
 */
export function cooldownUntil(output: string, now: number): number {
  const relative = /\bin\s+(\d+)\s*(s|sec|second|m|min|minute|h|hr|hour)s?\b/i.exec(output);
  if (relative) {
    const unit = relative[2]!.toLowerCase();
    const ms = Number(relative[1]) * (unit.startsWith("s") ? 1000 : unit.startsWith("m") ? minute : 60 * minute);
    return now + Math.min(Math.max(ms, minute), maxCooldownMs);
  }
  const absolute = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(output);
  if (absolute) {
    const hour = (Number(absolute[1]) % 12) + (absolute[3]!.toLowerCase() === "pm" ? 12 : 0);
    const at = new Date(now);
    at.setHours(hour, Number(absolute[2] ?? 0), 0, 0);
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
    return at.getTime();
  }
  return now + defaultCooldownMs;
}
