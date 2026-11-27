/**
 * Thread: one tracked bug / requirement, plus every message that continues it.
 * This module is the pure half — what a Thread id looks like and how to spot one in
 * raw text. Whether the Thread exists is the caller's business (see `Handler`).
 */

/** How a message found its Thread: replying to a known one, or naming it. */
export type ThreadRef = { threadId: string; via: "quote" | "ref" };

const publicIdPattern = /\b(SP[BT])-?(\d{1,5})\b/i;

/** `#7` when it starts a line or follows whitespace. */
const cardPattern = /(?:^|\s)#(\d{1,4})\b/;

/** Lark Base auto_number → the public id we show people: `SPB-0123`. */
export function workThread(prefix: string, digits: string | number): string {
  return `${prefix.toUpperCase()}-${String(digits).padStart(4, "0")}`;
}

export function cardThread(id: number): string {
  return `card:${id}`;
}

export type ThreadId = { kind: "work"; publicId: string } | { kind: "card"; id: number };

export function parseThreadId(threadId: string): ThreadId | undefined {
  const match = /^(SP[BT])-(\d+)$/.exec(threadId);
  if (match?.[1] && match[2]) return { kind: "work", publicId: workThread(match[1], match[2]) };
  const card = /^card:(\d+)$/.exec(threadId);
  return card ? { kind: "card", id: Number(card[1]) } : undefined;
}

/** `SPB-123` / `spb-0123` / `#7` anywhere in a message, normalized. Undefined when it names no Thread. */
export function threadRefIn(text: string): string | undefined {
  const work = publicIdPattern.exec(text);
  if (work?.[1] && work[2]) return workThread(work[1], work[2]);
  const card = cardPattern.exec(text);
  return card?.[1] ? cardThread(Number(card[1])) : undefined;
}

/** Every `SPB-…` / `SPT-…` in a text, normalized and deduplicated — a PR body can name several. */
export function workRefsIn(text: string): string[] {
  const ids = [...text.matchAll(new RegExp(publicIdPattern.source, "gi"))].map((match) => workThread(match[1]!, match[2]!));
  return [...new Set(ids)];
}

/**
 * Someone is asking about the Thread rather than adding to it. Such a message earns a
 * reply even without an @; everything else is collected silently.
 */
export function isStatusQuery(text: string): boolean {
  return /怎么样|咋样|咋回事|什么情况|啥情况|进度|进展|好了吗|好没好|修好了|解决了|状态|谁在跟/.test(text);
}
