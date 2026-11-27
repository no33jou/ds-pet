import { chatKey, type Attachment, type InboundMessage } from "./inbound.ts";

export type Held = Attachment & { messageId: string; index: number; chat: string; fromUserId: string; at: number };

/** 「截图 / 日志 + 一句话」 counts as one report when the words follow the files within this window. */
export const pairWindowMs = 2 * 60 * 1000;
/** Files older than this are forgotten; replying to one later finds nothing. */
const keepMs = 30 * 60 * 1000;
/** A sticker is chat, never a report's screenshot. */
const evidence = (held: Held): held is Evidence => held.kind !== "sticker";
export type Evidence = Held & { kind: Exclude<Held["kind"], "sticker"> };
/** One report never pulls in more than this many files. */
const maxPerReport = 9;

/**
 * Recent pictures, videos and files seen in chats, so a report can pick up its evidence
 * and a chat turn can look at what it is asked about. Nothing is downloaded here: a file costs a fetch only once a report needs it.
 * shortcut: words sent before the files, and replies to files older than 30 minutes, find
 * nothing; keep them in memory.db if people report that way.
 */
export class Attachments {
  #byMessage = new Map<string, Held[]>();

  note(message: InboundMessage) {
    if (!message.attachments?.length) return;
    const at = message.createdAtMs || Date.now();
    for (const [id, held] of this.#byMessage) if (at - held[0]!.at > keepMs) this.#byMessage.delete(id);
    const base = { messageId: message.id, chat: chatKey(message.chat), fromUserId: message.fromUserId.toString(), at };
    this.#byMessage.set(message.id, message.attachments.map((attachment, index) => ({ ...attachment, ...base, index })));
  }

  /** What one message carried; empty when it carried nothing or is older than the window. */
  of(messageId: string): Held[] {
    return this.#byMessage.get(messageId) ?? [];
  }

  /** Everything still held from one chat, oldest first. */
  recent(chat: string, at = Date.now()): Held[] {
    return [...this.#byMessage.values()].flat().filter((held) => held.chat === chat && at - held.at <= keepMs).sort((a, b) => a.at - b.at);
  }

  /**
   * The report's evidence: the message itself when it is a file (a reply to it), else everything
   * the same speaker sent in this chat in the two minutes before, oldest first.
   */
  pick(source: { id: string; fromUserId: bigint }, chat: string, at = Date.now()): Evidence[] {
    const own = this.#byMessage.get(source.id);
    if (own) return own.filter(evidence).slice(0, maxPerReport);
    const speaker = source.fromUserId.toString();
    return [...this.#byMessage.values()]
      .filter(([first]) => first!.chat === chat && first!.fromUserId === speaker && first!.at <= at && at - first!.at <= pairWindowMs)
      .sort(([a], [b]) => a!.at - b!.at)
      .flat()
      .filter(evidence)
      .slice(0, maxPerReport);
  }
}
