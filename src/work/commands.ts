/**
 * The owner's words for steering the Worker layer. Pure parsing only;
 * `WorkPool` carries them out.
 */

export type WorkCommand =
  | { kind: "status" }
  | { kind: "stats" }
  /** Clears every pool's cooldown, after the owner logged in again or topped up. */
  | { kind: "recover" }
  | { kind: "toggle"; enabled: boolean }
  /** `scope` is a workspace or a lane (查 / 轻 / 重); the pool tells which. */
  | { kind: "use"; agent: string; scope?: string };

/**
 * `work` / `work 状态` / `work 统计` / `work 恢复` / `work 开` / `work 关` / `work 用 agy` /
 * `work ios 用 agy` / `work 轻 用 ccds`. Leading @s are ignored.
 */
export function parseWorkCommand(text: string): WorkCommand | undefined {
  const trimmed = text.replace(/^(@\S+\s*)+/, "").trim();
  if (/^work(\s+(状态|status))?$/i.test(trimmed)) return { kind: "status" };
  if (/^work\s+(统计|stats)$/i.test(trimmed)) return { kind: "stats" };
  if (/^work\s+(恢复|recover)$/i.test(trimmed)) return { kind: "recover" };
  if (/^work\s+(开|开启|on)$/i.test(trimmed)) return { kind: "toggle", enabled: true };
  if (/^work\s+(关|关闭|off)$/i.test(trimmed)) return { kind: "toggle", enabled: false };
  const use = /^work\s+(?:(\S+)\s+)?用\s*(\S+)$/i.exec(trimmed);
  if (use?.[2]) return { kind: "use", agent: use[2], ...(use[1] ? { scope: use[1] } : {}) };
  return undefined;
}

export type PlanReply = { action: "approve" | "cancel" | "upgrade" } | { action: "revise"; note: string };

/**
 * `通过` / `改 先别动数据库` / `算了` / `升级`, each optionally naming the run (`P5 通过`, `通过 P5`).
 * Without a number it applies to the latest plan waiting for review, like a bare card reply.
 * `改` needs a separator so 「改天再说」 stays chat. `停` only counts with a number: on its own it is a word.
 */
export function parsePlanReply(text: string): (PlanReply & { runId?: number }) | undefined {
  let rest = text.trim();
  let id: { runId?: number } = {};
  const head = /^P(\d+)\s*/i.exec(rest);
  const tail = head ? null : /(?:^|\s)P(\d+)$/i.exec(rest);
  if (head) [id, rest] = [{ runId: Number(head[1]) }, rest.slice(head[0].length)];
  else if (tail) [id, rest] = [{ runId: Number(tail[1]) }, rest.slice(0, tail.index).trim()];
  if (/^(通过|批准|approve)$/i.test(rest)) return { action: "approve", ...id };
  if (/^(算了|取消|不用了)$/.test(rest) || (id.runId !== undefined && /^(停|停掉|stop)$/i.test(rest))) return { action: "cancel", ...id };
  if (/^(升级|upgrade)$/i.test(rest)) return { action: "upgrade", ...id };
  const revise = /^改[\s:：]+([\s\S]+)$/.exec(rest);
  if (revise?.[1]?.trim()) return { action: "revise", note: revise[1].trim(), ...id };
  return undefined;
}

/** The one line a group or a DM gets out of a plan: its 「结论：」, else its first line. */
export function conclusionOf(plan: string, max = 100): string {
  const marker = /^\**结论\**\s*[:：]/;
  const lines = plan.split("\n").map((line) => line.replace(/^[#>*\s-]+/, "").replace(/\*\*/g, "").trim()).filter(Boolean);
  const at = lines.findIndex((line) => marker.test(line));
  // `## 结论：` with the sentence on the next line is a heading, not an empty conclusion.
  const line = at < 0 ? (lines[0] ?? "") : lines[at]!.replace(marker, "").trim() || (lines[at + 1] ?? "");
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
