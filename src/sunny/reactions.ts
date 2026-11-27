import type { Model } from "../brain/deepseek.ts";

/** The keywords the model is told it may use, in prompt order; the IM server's `react` resolves them. */
export const reactionKeywords = ["赞", "爱心", "笑", "哭", "庆祝", "加油", "疑问", "惊讶"];

/**
 * `[[reaction:赞]]` on its own line (or alone) asks for a reaction instead of words. Returns the
 * keyword and the reply with the tag removed; `text` empty means "react only, say nothing".
 */
export function parseReaction(reply: string): { keyword?: string; text: string } {
  const match = /\[\[reaction[:：]\s*([^\]\s]+)\s*\]\]/.exec(reply);
  if (!match) return { text: reply.trim() };
  const text = reply.replace(match[0], "").trim();
  return { keyword: match[1]!, text };
}

/**
 * 围观: the model decides whether a message nobody addressed deserves a reaction, and which.
 * Kept small on purpose — the last few lines, no memory, no tools, a one-word JSON answer — and
 * skipped for what cannot carry a feeling (「嗯」, a bare [图片] / [表情] nobody has looked at).
 */
export const watcherInstruction = `你在一个群里围观，没人叫你。判断最后一条消息值不值得点个表情回应：好消息、被夸、搞笑、感谢、出了问题才点；普通闲聊、提问、工作讨论、看不懂的都不点，宁可不点。
只回 JSON：{"reaction": "关键词"} 或 {"reaction": null}。关键词只能是：${reactionKeywords.join(" / ")}`;

export function worthWatching(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= 2 && !/^(\[[^\]]{1,8}\]\s*)+$/.test(trimmed);
}

/** `lines` end with the message being judged; undefined = just listen. An unknown keyword is dropped. */
export async function watcherReaction(model: Pick<Model, "completeJSON">, lines: string[]): Promise<string | undefined> {
  const { reaction } = await model.completeJSON<{ reaction?: unknown }>([{ role: "system", content: watcherInstruction }, { role: "user", content: lines.join("\n") }], { tag: "react" });
  return typeof reaction === "string" && reactionKeywords.includes(reaction) ? reaction : undefined;
}
