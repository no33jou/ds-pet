import type { Config } from "../config.ts";
import { logger } from "../log.ts";
import type { Store } from "../memory/store.ts";
import type { Scene } from "../memory/visibility.ts";
import { fetchFile, maxBytes, type FetchFile } from "../secretary/media.ts";
import type { Secretary } from "../secretary/secretary.ts";
import type { Held } from "../sunny/attachments.ts";
import type { Directory } from "../sunny/directory.ts";
import { chatKey, type Chat, type InboundMessage } from "../sunny/inbound.ts";
import type { GithubWatch } from "../work/github.ts";
import type { WorkPool } from "../work/worker.ts";
import { proactiveMode, type ProactiveMode } from "../sunny/groups.ts";
import { renderAbilities, type AbilityFlags } from "./abilities.ts";
import type { Model, Tool } from "./deepseek.ts";
import type { Ocr } from "./ocr.ts";
import { buildChatPrompt, personaFor } from "./prompt.ts";
import type { WebClient } from "./query.ts";
import { cardTools, recordIntent } from "../secretary/actions.ts";
import type { ShowCard } from "../secretary/lookup.ts";
import { chatTools, type ChatFile } from "./tools.ts";
import { chatViewInstruction, type Vision } from "./vision.ts";

const log = logger("chat");

const maxPresent = 10;
/** Lines before the message being answered that also steer memory recall. */
const queryLines = 3;
/** Files `read_file` / `view_image` are offered. */
const maxReadable = 9;
const cacheSize = 50;
const documents = /\.(pdf|docx?|pptx?)$/i;

/** What a chat turn reads to build its prompt and pick its tools. */
export type ChatDeps = {
  config: Config;
  selfId: bigint;
  persona: string;
  store: Store;
  model: Model;
  directory: Directory;
  secretary: Secretary;
  /** The Worker layer; whether it may start agents is read live from config. */
  pool?: WorkPool;
  /** PR opened / merged → the group. Polls from `tick`. */
  github?: GithubWatch;
  /** Puts a sticker reaction on a message; absent when the channel has no reactions. */
  react?: (message: InboundMessage, keyword: string) => Promise<boolean>;
  /** The fish's own stickers (`~/.ds-pet/stickers.json`, from `ops/import-stickers.ts`): names for the prompt, and how to send one. */
  stickers?: { names: string[]; send: (chat: Chat, name: string, replyTo?: string) => Promise<string> };
  /** The authenticated DeepSeek client the web tools post through; absent = no web tools. */
  web?: WebClient;
  /** Documents and pictures → their text, for `read_file`; absent = the tool is not offered. */
  ocr?: Ocr;
  /** Pictures and stickers → what they show, for `view_image`; absent = the tool is not offered. */
  vision?: Vision;
  fetchFile?: FetchFile;
  /** `lark_query`: the chat model's read of the Bitable tables; absent = it is not offered. */
  board?: (show?: ShowCard) => { tool: Tool; line: string };
  /** `github_query` for this turn; built per turn because the workspaces hot-reload. Absent without `gh`. */
  githubQuery?: (show?: ShowCard) => { tool: Tool; line: string };
  /** `1a2b3c4 · 2026-11-07`, shown in 「你现在会的」. */
  version?: string;
  /** skills/lark-records/SKILL.md: how the record tools are used; given to the owner's turns only. */
  recordFlow?: string;
};

/**
 * One model answer: recall, prompt, the pictures being asked about and the
 * tools this chat may use. It decides what the model sees; app.ts decides when to ask and sends the answer.
 */
export class ChatTurns {
  #deps: ChatDeps;
  #ownerId: bigint;
  /** The chat's rolling topic summary. */
  #summary: (chat: Chat) => string;
  /** `read:` / `view:` + attachment URL → what came back; a sticker sent again costs nothing. */
  #cache = new Map<string, Promise<string>>();

  constructor(deps: ChatDeps, summary: (chat: Chat) => string) {
    this.#deps = deps;
    this.#ownerId = BigInt(deps.config.owner.sunnyUserId);
    this.#summary = summary;
  }

  /**
   * `focus` is the message being answered: it steers recall, and its reply link picks the
   * topic and puts the quoted message in front of the model.
   */
  async compose(chat: Chat, scene: Scene, extra?: string, focus?: InboundMessage): Promise<string> {
    const { store, model, config, directory, persona, selfId } = this.#deps;
    const recent = store.recentChat(chatKey(chat), config.memory.recentMessages);
    const query = [focus?.quoted?.text, ...recent.slice(-queryLines).map((line) => line.text)].filter(Boolean).join("\n");
    const memories = store.recall(scene, config.memory.recallPerScope, config.memory.groupHalfLifeDays, Date.now(), query, config.memory.recallMaxChars ?? 1200);
    const ids = [...new Set(memories.map((memory) => memory.subjectId).filter((id): id is string => id !== null))];
    const names = await directory.userNames(ids.map((id) => BigInt(id)));
    const where = chat.kind === "group" ? `群「${directory.groupName(chat.groupId)}」` : `和 ${await directory.userName(chat.userId)} 的私聊`;
    const quoted = focus?.quoted?.text
      ? {
          name: focus.quoted.fromUserId === selfId ? "你自己之前说的" : await directory.userName(focus.quoted.fromUserId),
          text: focus.quoted.text,
        }
      : undefined;
    // `extra` is the proactive instruction: a turn nobody asked for. It still reads public information
    // (the web, this chat's files and pictures); team data and writes wait for a question (chatTools).
    const proactive = Boolean(extra);
    const ownerDm = focus?.chat.kind === "dm" && focus.fromUserId === this.#ownerId;
    // One record / one PR the owner asks about in the DM comes back as a card too (secretary.showCard).
    // A card that went out answers the message, so a bare [skip] after it is swallowed like a record tool's.
    const show: ShowCard | undefined =
      ownerDm && !proactive
        ? async (card) => {
            const sent = await this.#deps.secretary.showCard(card);
            if (sent) this.#deps.secretary.noteActed(focus!.id);
            return sent;
          }
        : undefined;
    const turn = chatTools(
      config,
      { ownerDm, team: ownerDm || chat.kind === "group", proactive },
      {
        web: this.#deps.web,
        files: await this.#files(chat),
        board: this.#deps.board?.(show),
        github: this.#deps.githubQuery?.(show),
        ...(focus
          ? {
              cards: cardTools(
                this.#deps.secretary,
                focus,
                this.#deps.recordFlow,
                ownerDm || chat.kind === "group",
                // A card being answered counts even when the words are new: 「平台 iOS」 has no record keyword.
                recordIntent(focus.text) || this.#deps.secretary.cardAnswered(focus) !== undefined,
              ),
            }
          : {}),
      },
    );
    const messages = buildChatPrompt(personaFor(persona, this.tone(chat)), { where, names }, memories, recent, {
      summary: this.#summary(chat),
      abilities: this.#abilities(turn.lines, chat, turn.tools.some((tool) => tool.spec.function.name === "record_draft")),
      stickers: this.#deps.stickers?.names ?? [],
      ...(quoted ? { quoted } : {}),
      ...(focus ? { focusId: focus.id } : {}),
    });
    if (extra) messages.push({ role: "user", content: extra });
    return model.complete(messages, {
      tools: turn.tools,
      tag: "chat",
      // The lead a 「写不进去」 complaint needs: which tool ran, with what, and what came back.
      onToolCall: (call) => this.#deps.store.addToolCall({ chat: chatKey(chat), ...(focus ? { messageId: focus.id } : {}), ...call }),
    });
  }

  #fetch(file: Held) {
    if ((file.size ?? 0) > maxBytes[file.kind]) throw new Error("too large");
    return (this.#deps.fetchFile ?? fetchFile)(file.url, maxBytes[file.kind]);
  }

  /**
   * This chat's recent pictures, stickers and documents for `read_file` / `view_image`.
   * Nothing is fetched until the model asks, so a picture nobody needs costs no tokens.
   */
  async #files(chat: Chat): Promise<ChatFile[]> {
    const { ocr, vision } = this.#deps;
    if (!ocr && !vision) return [];
    const files = this.#deps.secretary.held.recent(chatKey(chat)).filter((file) => file.kind === "image" || file.kind === "sticker" || (file.kind === "file" && documents.test(file.name ?? ""))).slice(-maxReadable);
    return Promise.all(files.map(async (file) => {
      const name = file.name ?? (file.kind === "sticker" ? "表情包" : file.kind === "image" ? "图片" : "文件");
      return {
        name,
        from: await this.#deps.directory.userName(BigInt(file.fromUserId)),
        ...(ocr && file.kind !== "sticker" ? { read: () => this.#once(`read:${file.url}`, () => this.#fetch(file).then(({ bytes }) => ocr(bytes, name))) } : {}),
        ...(vision && file.kind !== "file"
          ? {
              view: () =>
                this.#once(`view:${file.url}`, () =>
                  this.#fetch(file).then(({ bytes, mime }) =>
                    // shortcut: an animated sticker is an MP4 the vision model cannot take; extract a frame (needs ffmpeg) if people send many.
                    isVideo(bytes, mime) ? "动图表情（视频格式），看不到画面" : vision.describe(bytes, mime || file.mime || "image/png", chatViewInstruction),
                  ),
                ),
            }
          : {}),
      };
    }));
  }

  /** A page is billed each time it is recognized, so each URL is asked once; a failure is not kept. */
  #once(key: string, run: () => Promise<string>): Promise<string> {
    let text = this.#cache.get(key);
    if (!text) {
      text = run();
      this.#cache.set(key, text);
      text.catch(() => this.#cache.delete(key));
      if (this.#cache.size > cacheSize) this.#cache.delete(this.#cache.keys().next().value!);
    }
    return text;
  }

  /** Which `## 语气：…` section of the persona applies. */
  tone(chat: Chat): string {
    if (chat.kind === "dm") return chat.userId === this.#ownerId ? "主人私聊" : "私聊";
    return this.#deps.config.sunny.groups.find((group) => group.id === chat.groupId.toString())?.tone ?? "闲聊群";
  }

  /** How proactive turns may run in this chat; DMs never. */
  proactiveMode(chat: Chat): ProactiveMode {
    return chat.kind === "group" ? proactiveMode(this.#deps.config.sunny.groups.find((group) => group.id === chat.groupId.toString())) : "off";
  }

  #proactiveFlag(chat: Chat): AbilityFlags["proactive"] {
    const mode = this.proactiveMode(chat);
    return mode === "free" || (mode === "limited" && this.#deps.config.proactive.enabled) ? mode : undefined;
  }

  /** Read from what is wired now, so an upgrade shows up on the next reply (work can be toggled live). */
  #abilities(tools: string[], chat: Chat, records: boolean): string {
    const { config, stickers, react, github, pool, version } = this.#deps;
    return renderAbilities({
      voice: config.voice?.replyWithVoice ? config.voice.maxChars : false,
      stickers: Boolean(stickers?.names.length),
      reactions: Boolean(react),
      vision: Boolean(this.#deps.vision),
      github: Boolean(github && config.work?.github),
      weekly: Boolean(config.secretary.weeklyAt),
      work: Boolean(pool?.enabled),
      tools,
      records,
      proactive: this.#proactiveFlag(chat),
      ...(version ? { version } : {}),
    });
  }

  scene(chat: Chat, speakerId: bigint): Scene {
    if (chat.kind === "dm") {
      return { kind: "dm", userId: chat.userId.toString(), isOwner: chat.userId === this.#ownerId };
    }
    const speaker = speakerId.toString();
    const recent = this.#deps.store.recentChat(chatKey(chat), this.#deps.config.memory.recentMessages);
    const present = [...new Set(recent.filter((line) => !line.isSelf && line.speakerId !== speaker).map((line) => line.speakerId))];
    return { kind: "group", groupId: chat.groupId.toString(), speakerId: speaker, presentIds: present.slice(-maxPresent) };
  }
}

/** MP4 / MOV (`ftyp` at byte 4), whatever the CDN called it. */
function isVideo(bytes: Uint8Array, mime: string | undefined): boolean {
  return Boolean(mime?.startsWith("video/")) || Buffer.from(bytes.subarray(4, 8)).toString("latin1") === "ftyp";
}
