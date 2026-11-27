import { logger } from "../log.ts";
import type { Store } from "../memory/store.ts";
import type { LarkBase } from "../secretary/bitable.ts";
import type { Secretary } from "../secretary/secretary.ts";
import { kindLabel } from "../secretary/cards.ts";
import type { Directory } from "../sunny/directory.ts";
import { chatKey, type InboundMessage } from "../sunny/inbound.ts";
import type { Sender } from "../sunny/sender.ts";
import { isStatusQuery, parseThreadId } from "./ref.ts";

const log = logger("thread");

/** What the gate decided: which Thread, and through which door. */
export type ThreadVerdict = { threadId: string; via: "quote" | "ref"; explicit: boolean };

const clock = (at: number) => new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * The subscriber side of Thread 直通: every event that names a known
 * bug / requirement lands here instead of going through the router's judgement again.
 *
 * v1 only collects. It answers when someone asks about the Thread or @s the fish, and stays
 * quiet otherwise, which is where the saved model calls come from. When the Worker layer
 * arrives this class is what it replaces: same subscription, a session that executes.
 */
export class ThreadHandler {
  #store: Store;
  #base: LarkBase;
  #sender: Sender;
  #directory: Directory;
  #secretary?: Pick<Secretary, "onThread">;

  constructor(deps: { store: Store; base: LarkBase; sender: Sender; directory: Directory; secretary?: Pick<Secretary, "onThread"> }) {
    this.#store = deps.store;
    this.#base = deps.base;
    this.#sender = deps.sender;
    this.#directory = deps.directory;
    this.#secretary = deps.secretary;
  }

  /**
   * True when something answered. `defer`: the caller answers what the secretary does not, so the
   * card's status is not rendered here.
   */
  async handle(message: InboundMessage, verdict: ThreadVerdict, options: { defer?: boolean } = {}): Promise<boolean> {
    const speakerName = await this.#directory.userName(message.fromUserId);
    this.#store.attachThreadEvent({
      threadId: verdict.threadId,
      messageId: message.id,
      chat: chatKey(message.chat),
      speakerId: message.fromUserId.toString(),
      speakerName,
      text: message.text,
      at: message.createdAtMs || Date.now(),
    });
    log.debug("thread event", { threadId: verdict.threadId, via: verdict.via, explicit: verdict.explicit });

    // An answer to the fish's question, or 「开始做了 / 做完了」: the secretary acts and answers.
    if (await this.#secretary?.onThread(message, verdict.threadId)) return true;
    // A direct question or an @ gets an answer; anything else is collected for the digest.
    if (options.defer || (!verdict.explicit && !isStatusQuery(message.text))) return false;
    const text = await this.#render(verdict.threadId);
    await this.#sender.send({ chat: message.chat, text, replyTo: message.chat.kind === "group" ? message.id : undefined });
    return true;
  }

  async #render(threadId: string): Promise<string> {
    const ref = parseThreadId(threadId);
    const lines: string[] = [];
    if (ref?.kind === "card") {
      const card = this.#store.candidate(ref.id);
      if (!card) return `没找到 #${ref.id} 这张候选卡`;
      lines.push(`#${card.id} 疑似${kindLabel[card.kind]}：${card.title}`);
      lines.push(`状态：${card.status === "pending" ? "等 owner 确认" : card.status}`);
    } else {
      const local = this.#store.workItemByPublicId(threadId);
      let title = local?.title;
      let status = "状态：飞书里没找到这条";
      try {
        const found = await this.#base.byPublicId(threadId);
        // The board is the source of truth; the local row is just a cache of what we recorded.
        title = title ?? found?.record.title.split("\n")[0];
        if (found) status = `状态：${found.record.status}`;
      } catch (error) {
        log.warn("status lookup failed", { threadId, error: String(error) });
      }
      lines.push([threadId, title].filter(Boolean).join(" "));
      lines.push(status);
    }
    const recent = this.#store.recentThreadEvents(threadId, 3);
    const spoken = recent.filter((event) => event.text);
    if (spoken.length > 0) {
      lines.push("最近的动静：");
      lines.push(...spoken.map((event) => `- ${event.speakerName || "？"} ${clock(event.at)}：${event.text}`));
    }
    return lines.join("\n");
  }
}
