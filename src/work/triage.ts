import type { Model } from "../brain/deepseek.ts";
import { logger } from "../log.ts";

const log = logger("triage");

/**
 * How much process a task gets:
 * `ask` reads and answers, nobody reviews; `light` (copy, colours) and `heavy` both end in a plan
 * the owner reviews, on a cheap and a strong model respectively.
 */
export const laneNames = ["ask", "light", "heavy"] as const;
export type LaneName = (typeof laneNames)[number];

export const laneLabel: Record<LaneName, string> = { ask: "查", light: "轻", heavy: "重" };

const words: Record<string, LaneName> = { 查: "ask", ask: "ask", 轻: "light", light: "light", 重: "heavy", heavy: "heavy" };

/** The lane a word names: 「查」「轻」「重」 or its English name. */
export const laneOf = (word: string): LaneName | undefined => words[word.toLowerCase()];

/** `查 启动页动画怎么实现的` / `轻 …` / `重 …`: the owner picks the lane and the model is not asked. */
export function laneOverride(task: string): { lane: LaneName; task: string } | undefined {
  const match = /^(\S+)\s+(\S[\s\S]*)$/.exec(task.trim());
  const lane = match ? laneOf(match[1]!) : undefined;
  return lane ? { lane, task: match![2]! } : undefined;
}

// 「实现」 is left out on purpose: 「怎么实现的」 is the most common question there is.
const changes = /改|修|加上|添加|新增|删|换成|替换|重构|优化|\b(fix|add|remove|change|implement|refactor)\b/i;

/** The model's lane is a suggestion: a task that asks for a change is never answered without a review. */
export function clampLane(lane: LaneName, task: string): LaneName {
  return lane === "ask" && changes.test(task) ? "light" : lane;
}

export type Triage = { lane: LaneName; reason: string };

const system = `你给 研发团队的开发任务分档，只输出 JSON：{"lane": "ask" | "light" | "heavy", "reason": "不超过 20 字"}。
- ask：只是想知道现状，不改任何东西。看某个功能怎么实现的、某句文案在哪、某个值现在是多少。
- light：改动很小、位置明确、不动逻辑。改文案、颜色、间距、图标、常量。
- heavy：其余全部。新功能、修 bug、重构、原因不明的问题、涉及多个模块。
拿不准就选 heavy。`;

/** One model call; any failure or nonsense lands on `heavy`, the lane with the most scrutiny. */
export async function triage(task: string, hint: string, model?: Pick<Model, "completeJSON">): Promise<Triage> {
  if (!model) return { lane: "heavy", reason: "" };
  try {
    const answer = await model.completeJSON<{ lane?: unknown; reason?: unknown }>([
      { role: "system", content: system },
      { role: "user", content: hint ? `任务：${task}\n\n${hint}` : `任务：${task}` },
    ], { tag: "triage" });
    const lane = typeof answer.lane === "string" ? laneOf(answer.lane) : undefined;
    if (!lane) throw new Error(`unknown lane ${JSON.stringify(answer.lane)}`);
    return { lane: clampLane(lane, task), reason: typeof answer.reason === "string" ? answer.reason.slice(0, 40) : "" };
  } catch (error) {
    log.warn("triage failed, treating the task as heavy", { error: String(error) });
    return { lane: "heavy", reason: "分档没成，按重任务走" };
  }
}
