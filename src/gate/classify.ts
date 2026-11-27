import { parseGroupCommand, type GroupCommand } from "../sunny/groups.ts";
import type { InboundMessage } from "../sunny/inbound.ts";
import type { ThreadRef } from "../thread/ref.ts";
import { parseWorkCommand } from "../work/commands.ts";

export type Verdict =
  | { kind: "ignore"; reason: string }
  /** DM from the owner: secretary commands first, chat otherwise. */
  | { kind: "owner-dm" }
  | { kind: "dm" }
  /** @大肥鱼 in an allowed group. */
  | { kind: "mention" }
  /** @大肥鱼 asked to record a bug or requirement. `auto` lets the model decide which. */
  /** @大肥鱼 work …: hand it to the worker layer. */
  | { kind: "work"; prompt: string }
  /** A message that continues a known bug / requirement: straight to its Thread. */
  | { kind: "thread"; threadId: string; via: "quote" | "ref"; explicit: boolean }
  /** Any other message in an allowed group: context, and input to passive detection. */
  | { kind: "observe" }
  /** The owner's `@大肥鱼 /init · /closeGroup · /setTone …` in a group, allowed or not yet. */
  | { kind: "group-command"; command: GroupCommand };

export type GateContext = {
  selfId: bigint;
  ownerId: bigint;
  groupAllowlist: ReadonlySet<string>;
  startedAtMs: number;
  staleAfterMs: number;
  nowMs: number;
  /** Marks the id as seen and reports whether it already was. */
  seenBefore: (messageId: string) => boolean;
  /** Whether a work command is allowed to start an agent (live `work.enabled`). */
  workEnabled?: boolean;
  /** Which Thread this message continues, if any. Optional so the gate stays pure and testable. */
  resolveThread?: (message: InboundMessage) => ThreadRef | undefined;
};

/** Only an explicit `work …` starts a coding agent; queries stay in chat. */
export function workIntent(text: string): string | undefined {
  const trimmed = text.trim();
  return /^work\s+\S/i.test(trimmed) && !parseWorkCommand(trimmed) ? trimmed : undefined;
}

/**
 * Sunny's own accounts: uid 1 is SunnyTeam, which DMs login notices ("New Login. Dear …").
 * Nobody reads the fish's answers there, and nothing in them is worth remembering.
 */
export const systemUsers = new Set([1n]);

/** Ordered, short-circuiting rules. Pure. */
export function classify(message: InboundMessage, ctx: GateContext): Verdict {
  if (message.fromUserId === ctx.selfId) return { kind: "ignore", reason: "self" };
  if (systemUsers.has(message.fromUserId)) return { kind: "ignore", reason: "system" };
  if (message.replay) return { kind: "ignore", reason: "replay" };
  if (message.createdAtMs < ctx.startedAtMs || ctx.nowMs - message.createdAtMs > ctx.staleAfterMs) {
    return { kind: "ignore", reason: "stale" };
  }
  if (ctx.seenBefore(message.id)) return { kind: "ignore", reason: "duplicate" };
  if (message.isEncrypted) return { kind: "ignore", reason: "encrypted" };
  // Voice arrives here already transcribed; images and stickers carry no text and fall out.
  if (!message.text.trim()) return { kind: "ignore", reason: "not-text" };

  // Owner DMs stay with the secretary — card replies and "SPB-0123 怎么样了" already work there —
  // unless they explicitly ask the Worker to look at something.
  if (message.chat.kind === "dm" && message.fromUserId === ctx.ownerId) {
    const task = ctx.workEnabled ? workIntent(message.text) : undefined;
    return task ? { kind: "work", prompt: task } : { kind: "owner-dm" };
  }
  // Before the allowlist: this is how a group gets onto it.
  if (message.chat.kind === "group" && message.fromUserId === ctx.ownerId && message.mentionedUserIds.includes(ctx.selfId)) {
    const command = parseGroupCommand(message.text);
    if (command) return { kind: "group-command", command };
  }
  if (message.chat.kind === "group" && !ctx.groupAllowlist.has(message.chat.groupId.toString())) {
    return { kind: "ignore", reason: "group-not-allowed" };
  }

  // Agent runs belong to the owner alone — everyone else in a group just talks. Recording is not
  // routed here: 「记个 bug」 reaches the chat model, which has the record tools on the owner's turns.
  const explicit = message.mentionedUserIds.includes(ctx.selfId);
  // Replying to the fish is talking to it, @ or not; a Thread still only answers an @ (or it would chime in on every reply to a card).
  const addressed = explicit || message.quoted?.fromUserId === ctx.selfId;
  const ownerAsks = addressed && message.fromUserId === ctx.ownerId;

  // An agent run still needs the @: a reply like 「帮我看看」 is too easy to send by accident.
  const task = ctx.workEnabled && ownerAsks && explicit ? workIntent(message.text.replace(/^(@\S+\s*)+/, "")) : undefined;
  if (task) return { kind: "work", prompt: task };

  // An @ on a Thread still lands here: the app hands what the secretary does not answer to the chat model.
  const thread = ctx.resolveThread?.(message);
  if (thread) return { kind: "thread", threadId: thread.threadId, via: thread.via, explicit };

  if (message.chat.kind === "dm") return { kind: "dm" };
  // @all is an announcement, not a question to the fish: treat it as ordinary context.
  return addressed ? { kind: "mention" } : { kind: "observe" };
}

/** Bounded set for `seenBefore`; old ids fall out in insertion order. */
export function seenSet(capacity = 5_000) {
  const ids = new Set<string>();
  return (id: string) => {
    if (ids.has(id)) return true;
    ids.add(id);
    if (ids.size > capacity) ids.delete(ids.values().next().value as string);
    return false;
  };
}
