/**
 * The owner's commands in a group, always with an @ of the fish:
 *   @大肥鱼 /init [群名]   the fish starts working here (and keeps the name; Sunny cannot tell it)
 *   @大肥鱼 /closeGroup         it leaves this group's list and goes quiet here again
 *   @大肥鱼 /setTone 工作群      which `## 语气：…` section of the persona speaks here
 *   @大肥鱼 /freeChat on|off     free chat: every message gets a look, no cooldown (on) · never unasked (off)
 * Case-insensitive; the whole message must be the command.
 */
export type GroupCommand = { kind: "on"; name?: string } | { kind: "off" } | { kind: "tone"; tone: string } | { kind: "free"; on: boolean };

/**
 * How the fish may speak unasked in a group: `free` after `/freeChat on`,
 * `off` after `/freeChat off` or in a 工作群, else the rate-limited `limited`.
 */
export type ProactiveMode = "free" | "limited" | "off";

export function proactiveMode(group: { tone?: string; freeChat?: boolean } | undefined): ProactiveMode {
  if (!group || group.freeChat === false) return "off";
  if (group.freeChat) return "free";
  return group.tone === "工作群" ? "off" : "limited";
}

/** Free chat's only limit: the model still decides each time whether to speak. */
export const freeChatDailyCap = 1000;

export function parseGroupCommand(text: string): GroupCommand | undefined {
  const said = text.replace(/^(@\S+\s*)+/, "").trim();
  const on = said.match(/^\/init(?:Group)?(?:\s+(.{1,40}))?$/i);
  if (on) return { kind: "on", ...(on[1]?.trim() ? { name: on[1].trim() } : {}) };
  if (/^\/closeGroup$/i.test(said)) return { kind: "off" };
  const free = said.match(/^\/freeChat\s+(on|off|开|关)$/i);
  if (free) return { kind: "free", on: /^(on|开)$/i.test(free[1]!) };
  const tone = said.match(/^\/setTone\s+(\S{1,20})$/i);
  return tone ? { kind: "tone", tone: tone[1]! } : undefined;
}
