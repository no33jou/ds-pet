import { extractMemories, type Extraction, type Wish } from "../brain/extract.ts";
import type { Model } from "../brain/deepseek.ts";
import { logger } from "../log.ts";
import { chatKey, type Chat } from "../sunny/inbound.ts";
import { junk } from "./hygiene.ts";
import type { LoggedLine, Memory, Store } from "./store.ts";
import { clampVisibility, type Scene } from "./visibility.ts";

const log = logger("learner");

/** New lines a chat must gather before one extraction runs; also how far apart windows sit. */
export const extractWindow = 12;
const relatedLimit = 8;

const cursorKey = (key: string) => `extract.${key}`;
export const summaryKey = (key: string) => `summary.${key}`;

/**
 * Long-term memory, written in non-overlapping windows: every
 * `extractWindow` logged lines of a chat — @ or not — go through one model call that adds,
 * updates or deletes memories and refreshes the chat's rolling summary. One window at a time
 * per chat; a failed window is skipped rather than retried, so an outage cannot become a storm.
 */
export class Learner {
  #store: Store;
  #model: Model;
  #ownerId: bigint;
  #halfLifeDays: number;
  #onWish?: (wish: { id: number; content: string; whoName: string; chat: Chat }) => Promise<void>;
  #busy = new Map<string, Promise<void>>();

  constructor(deps: {
    store: Store;
    model: Model;
    ownerId: bigint;
    groupHalfLifeDays: number;
    /** A new wish was written; tell the owner. */
    onWish?: (wish: { id: number; content: string; whoName: string; chat: Chat }) => Promise<void>;
  }) {
    this.#store = deps.store;
    this.#model = deps.model;
    this.#ownerId = deps.ownerId;
    this.#halfLifeDays = deps.groupHalfLifeDays;
    this.#onWish = deps.onWish;
  }

  /** The chat's topic summary, for the prompt. Empty until the first window ran. */
  summary(chat: Chat): string {
    return this.#store.get(summaryKey(chatKey(chat))) ?? "";
  }

  /** 「别记这个」: whatever is waiting for extraction is never extracted. */
  skip(chat: Chat) {
    const key = chatKey(chat);
    this.#store.set(cursorKey(key), String(this.#store.latestChatId(key)));
  }

  /** Call after logging a line. Resolves when the window (if one was due) has been applied. */
  observe(chat: Chat): Promise<void> {
    const key = chatKey(chat);
    const running = this.#busy.get(key);
    if (running) return running;
    const stored = this.#store.get(cursorKey(key));
    if (stored === undefined) {
      // A chat seen for the first time — or a database from before windows — starts now,
      // instead of re-reading history the old per-reply extraction already went through.
      this.skip(chat);
      return Promise.resolve();
    }
    const lines = this.#store.chatAfter(key, Number(stored), extractWindow * 2);
    if (lines.length < extractWindow) return Promise.resolve();
    this.#store.set(cursorKey(key), String(lines.at(-1)!.id));
    const job = this.#learn(chat, lines)
      .catch((error) => log.warn("extraction failed; window skipped", { chat: key, error: String(error) }))
      .finally(() => this.#busy.delete(key));
    this.#busy.set(key, job);
    return job;
  }

  async #learn(chat: Chat, lines: LoggedLine[]) {
    const key = chatKey(chat);
    const speakers = new Map<string, string>();
    for (const line of lines) if (!line.isSelf) speakers.set(line.speakerName, line.speakerId);
    const scene: Scene =
      chat.kind === "dm"
        ? { kind: "dm", userId: chat.userId.toString(), isOwner: chat.userId === this.#ownerId }
        : { kind: "group", groupId: chat.groupId.toString(), speakerId: "", presentIds: [...speakers.values()] };
    const text = lines.map((line) => line.text).join("\n");
    const known = this.#store.related(scene, text, relatedLimit, this.#halfLifeDays);
    // Wishes only from groups and the owner: a stranger's DM is not passed on, not even as product feedback.
    const wishesHere = scene.kind === "group" || scene.isOwner;
    const open = wishesHere ? this.#store.wishes("open", 20).map((wish) => wish.content) : [];
    const extraction = await extractMemories(this.#model, { lines, known, summary: this.summary(chat), wishes: open });
    const counts = this.#apply(key, scene, speakers, known, extraction);
    if (extraction.summary) this.#store.set(summaryKey(key), extraction.summary);
    const wished = wishesHere ? await this.#wish(chat, speakers, extraction.wishes, open) : 0;
    log.debug("window learned", { chat: key, lines: lines.length, ...counts, wished, summary: Boolean(extraction.summary) });
  }

  async #wish(chat: Chat, speakers: Map<string, string>, wishes: Wish[], open: string[]): Promise<number> {
    let written = 0;
    for (const wish of wishes) {
      const whoId = speakers.get(wish.who);
      // Someone in this window, and not a wish already on the list.
      if (!whoId || open.includes(wish.content)) continue;
      const id = this.#store.addWish({ content: wish.content, whoId, whoName: wish.who, sourceChat: chatKey(chat) });
      written += 1;
      await this.#onWish?.({ id, content: wish.content, whoName: wish.who, chat }).catch((error) => log.warn("wish notice failed", { error: String(error) }));
    }
    return written;
  }

  #apply(key: string, scene: Scene, speakers: Map<string, string>, known: Memory[], extraction: Extraction) {
    const present = new Set(speakers.values());
    // Hy-Memory's multi-speaker rule, enforced here rather than trusted to the prompt: a
    // memory about a person changes only when that person spoke in this window.
    const mayTouch = (id: number) => {
      const memory = known.find((candidate) => candidate.id === id);
      return Boolean(memory) && (!memory!.subjectId || present.has(memory!.subjectId));
    };
    const counts = { added: 0, updated: 0, deleted: 0, junk: 0 };
    for (const op of extraction.ops) {
      if (op.op !== "delete" && junk(op.content)) {
        counts.junk++;
        continue;
      }
      if (op.op === "add") {
        const whoId = op.about === "person" && op.who ? speakers.get(op.who) : undefined;
        const about = whoId ? "speaker" : op.about === "self" ? "self" : "group";
        const factScene: Scene = scene.kind === "dm" ? scene : { ...scene, speakerId: whoId ?? "" };
        this.#store.addMemory(clampVisibility({ about, personTrait: op.personTrait }, factScene), op.content, key, Date.now(), op.keywords);
        counts.added++;
      } else if (op.op === "update" && mayTouch(op.id)) {
        this.#store.updateMemory(op.id, op.content, Date.now(), op.keywords);
        counts.updated++;
      } else if (op.op === "delete" && mayTouch(op.id)) {
        this.#store.deleteMemory(op.id);
        counts.deleted++;
      }
    }
    return counts;
  }
}
