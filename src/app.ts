import { rewriteConfig, type Config } from "./config.ts";
import { ChatTurns, type ChatDeps } from "./brain/chat.ts";
import { freeChatInstruction, proactiveInstruction, skipToken } from "./brain/prompt.ts";
import { classify, seenSet, type Verdict } from "./gate/classify.ts";
import { logger } from "./log.ts";
import { ownerMemoryCommand, type Names } from "./memory/commands.ts";
import { Learner } from "./memory/learner.ts";
import { canSpeak, isDue, isWeeklyDue } from "./scheduler/policy.ts";
import { freeChatDailyCap, proactiveMode, type GroupCommand } from "./sunny/groups.ts";
import { chatKey, type Chat, type InboundMessage } from "./sunny/inbound.ts";
import { watcherReaction, worthWatching } from "./sunny/reactions.ts";
import { parseReply } from "./sunny/reply.ts";
import type { Sender } from "./sunny/sender.ts";
import type { ThreadHandler } from "./thread/handler.ts";
import { threadRefIn, type ThreadRef } from "./thread/ref.ts";

const log = logger("app");

const forgetWindowMs = 30 * 60 * 1000;
/** Lines a 围观 reaction reads: the message and a little of what led to it. */
const watchLines = 4;
/** Verdicts where a person is waiting for the fish to answer. */
const addressedKinds = new Set(["mention", "dm", "owner-dm"]);
const stuckLine = "本鱼卡住了，等会儿再问我一次～";

export type AppDeps = ChatDeps & {
  sender: Sender;
  threads: ThreadHandler;
  /** Where `@大肥鱼 /init · /closeGroup · /setTone` are saved; absent = they last until the restart. */
  configFile?: string;
};

/** Routes every inbound message and drives the periodic work. */
export class DsPet {
  #deps: AppDeps;
  #ownerId: bigint;
  #groups: Set<string>;
  #startedAtMs = Date.now();
  #seenBefore = seenSet();
  #lastProactiveAt = 0;
  #proactiveBusy = new Set<string>();
  /** chatKey → when the fish last reacted while watching, for the observe cooldown. */
  #watchedAt = new Map<string, number>();
  #learner: Learner;
  #turns: ChatTurns;
  /** chatKey → the tail of that chat's work: one message at a time per chat, chats in parallel. */
  #queues = new Map<string, Promise<void>>();

  constructor(deps: AppDeps) {
    this.#deps = deps;
    this.#ownerId = BigInt(deps.config.owner.sunnyUserId);
    this.#groups = new Set(deps.config.sunny.groups.map((group) => group.id));
    this.#learner = new Learner({
      store: deps.store,
      model: deps.model,
      ownerId: this.#ownerId,
      groupHalfLifeDays: deps.config.memory.groupHalfLifeDays,
      onWish: async (wish) => {
        const where = await this.#names.chat(chatKey(wish.chat));
        await this.say({ kind: "dm", userId: this.#ownerId }, `🐟 进化需求 #${wish.id}（${wish.whoName} · ${where}）：${wish.content}\n回「进化清单」看全部`);
      },
    });
    this.#turns = new ChatTurns(deps, (chat) => this.#learner.summary(chat));
  }

  #names: Names = {
    chat: async (key) => {
      const [kind, id] = key.split(":");
      if (!id || !/^\d+$/.test(id)) return key;
      return kind === "group" ? this.#deps.directory.groupName(BigInt(id)) : `和 ${await this.#deps.directory.userName(BigInt(id))} 的私聊`;
    },
    user: async (id) => (/^\d+$/.test(id) ? this.#deps.directory.userName(BigInt(id)) : id),
  };

  async onMessage(message: InboundMessage) {
    const asked = this.#askBefore(message);
    const verdict = classify(asked, {
      selfId: this.#deps.selfId,
      ownerId: this.#ownerId,
      groupAllowlist: this.#groups,
      startedAtMs: this.#startedAtMs,
      staleAfterMs: this.#deps.config.sunny.staleAfterSec * 1000,
      nowMs: Date.now(),
      seenBefore: this.#seenBefore,
      workEnabled: this.#deps.pool?.enabled ?? false,
      resolveThread: (message) => this.#resolveThread(message),
    });
    if (verdict.kind === "ignore") {
      log.debug("ignored", { id: message.id, reason: verdict.reason });
      return;
    }
    this.#deps.secretary.noteAttachments(message);
    // Two quick messages in one chat used to run two model calls side by side: neither saw the
    // other's reply, and the answers could land out of order.
    const key = chatKey(message.chat);
    const turn = (this.#queues.get(key) ?? Promise.resolve()).then(async () => {
      try {
        await this.#remember(message);
        await this.#route(asked, verdict);
      } catch (error) {
        log.error("handling failed", { id: message.id, verdict: verdict.kind, error: String(error) });
        // Someone who spoke to the fish gets a word back; a line it merely overheard does not.
        if (addressedKinds.has(verdict.kind)) await this.say(message.chat, stuckLine, message.chat.kind === "group" ? message.id : undefined).catch(() => undefined);
      }
    });
    this.#queues.set(key, turn);
    await turn;
    if (this.#queues.get(key) === turn) this.#queues.delete(key);
  }

  /**
   * 「看看飞书的任务」 and then a bare 「@大肥鱼」 is one ask sent as two messages. The bare mention is
   * routed with the same speaker's previous line (≤2 min) unless the fish already answered it.
   * The log keeps the original message.
   */
  #askBefore(message: InboundMessage): InboundMessage {
    if (message.chat.kind !== "group" || !message.mentionedUserIds.includes(this.#deps.selfId)) return message;
    if (message.text.replace(/^(@\S+\s*)+/, "").trim()) return message;
    const lines = this.#deps.store.recentChat(chatKey(message.chat), 5);
    const last = lines.findLast((line) => line.isSelf || line.speakerId === message.fromUserId.toString());
    if (!last || last.isSelf || message.createdAtMs - last.at > 120_000) return message;
    return { ...message, text: `${message.text.trim()} ${last.text}` };
  }

  /**
   * Which Thread a message continues: the quoted message's Thread, else a
   * Thread named in the text. Deterministic — this is the fast path that keeps the router out.
   */
  #resolveThread(message: InboundMessage): ThreadRef | undefined {
    const quoted = message.quoted?.id;
    if (quoted) {
      const known = this.#deps.store.threadForMessage(quoted);
      if (known) return { threadId: known, via: "quote" };
    }
    const ref = threadRefIn(message.text);
    if (!ref) return undefined;
    // A `#7` only means a card when that card exists; otherwise it is just text.
    if (ref.startsWith("card:") && !this.#deps.store.candidate(Number(ref.slice("card:".length)))) return undefined;
    return { threadId: ref, via: "ref" };
  }

  async #route(message: InboundMessage, verdict: Exclude<Verdict, { kind: "ignore" }>) {
    const { secretary, threads } = this.#deps;
    switch (verdict.kind) {
      case "observe":
        await secretary.observe(message);
        if (!(await this.#proactive(message.chat, new Date(), message))) await this.#watchReact(message);
        return;
      case "work":
        await this.#deps.pool?.start(verdict.prompt, message);
        return;
      case "thread": {
        // Asked with an @, or the owner on a card: what the secretary does not answer outright (a
        // one-word 「确认」, an answer to its question, a short 「做完了」) is the chat model's, which holds the tools.
        const toModel = verdict.explicit || (message.fromUserId === this.#ownerId && verdict.threadId.startsWith("card:"));
        if ((await threads.handle(message, verdict, { defer: toModel })) || !toModel) return;
        await this.#chat(message);
        return;
      }
      case "owner-dm": {
        if (await this.#workControl(message)) return;
        const card = secretary.cardAnswered(message);
        if (card !== undefined && (await secretary.onThread(message, `card:${card}`))) return;
        if (await secretary.handleOwnerDm(message.text)) return;
        await this.#chat(message);
        return;
      }
      case "dm":
        await this.#chat(message);
        return;
      case "group-command":
        await this.#groupCommand(message, verdict.command);
        return;
      case "mention":
        if (await this.#workControl(message)) return;
        await this.#chat(message);
        return;
    }
  }

  /**
   * `@大肥鱼 /init · /closeGroup · /setTone … · /freeChat on|off` from the owner in a group. The change is applied
   * to the running fish and to the config file alike — the file's own list, so a hand edit made
   * meanwhile survives — and takes effect from the next message.
   */
  async #groupCommand(message: InboundMessage, command: GroupCommand) {
    if (message.chat.kind !== "group") return;
    const id = message.chat.groupId.toString();
    const tones = [...this.#deps.persona.matchAll(/^## 语气：(.+)$/gm)].map((match) => match[1]!.trim());
    if (command.kind === "tone" && !tones.includes(command.tone)) {
      return this.say(message.chat, `人设里没有「${command.tone}」这种语气，有：${tones.join(" / ") || "（还没写）"}`, message.id);
    }
    const listed = this.#deps.config.sunny.groups.find((group) => group.id === id);
    if (!listed && command.kind !== "on") return this.say(message.chat, "本鱼还没在这个群上班，先 @我 /init", message.id);
    const apply = (groups: Config["sunny"]["groups"]) => {
      const index = groups.findIndex((group) => group.id === id);
      if (command.kind === "off") return void (index >= 0 && groups.splice(index, 1));
      const group = index >= 0 ? groups[index]! : { id, name: `群${id}` };
      if (index < 0) groups.push(group);
      if (command.kind === "on" && command.name) group.name = command.name;
      if (command.kind === "tone") group.tone = command.tone;
      if (command.kind === "free") group.freeChat = command.on;
    };
    apply(this.#deps.config.sunny.groups);
    if (command.kind === "off") this.#groups.delete(id);
    else this.#groups.add(id);
    let saved = true;
    if (this.#deps.configFile) {
      try {
        rewriteConfig(this.#deps.configFile, (config) => apply(config.sunny.groups));
      } catch (error) {
        saved = false;
        log.error("group command not saved", { group: id, error: String(error) });
      }
    }
    const name = (this.#deps.config.sunny.groups.find((group) => group.id === id) ?? listed)?.name ?? `群${id}`;
    const reply = {
      on: listed
        ? `本鱼本来就在「${name}」上班～`
        : `本鱼在「${name}」上岗啦～${command.kind === "on" && command.name ? "" : "（回「@大肥鱼 /init 群名」给这个群起个名）"}`,
      off: "好，本鱼在这个群下班了。主人 @我 /init 就回来～",
      tone: `「${name}」以后用「${command.kind === "tone" ? command.tone : ""}」的语气说话`,
      free:
        command.kind === "free" && command.on
          ? `「${name}」开启自由聊天：每条消息本鱼都看，想接就接，一天最多 ${freeChatDailyCap} 句～`
          : `好，在「${name}」只有 @我 才说话`,
    }[command.kind];
    log.info("group command", { group: id, command: command.kind, saved });
    await this.say(message.chat, saved ? reply : `${reply}（没写进配置，重启后就没了）`, message.id);
  }

  /** `work …` commands, and in the DM plan reviews (通过 / 改 … / 算了). Owner only. */
  async #workControl(message: InboundMessage): Promise<boolean> {
    const pool = this.#deps.pool;
    if (!pool || message.fromUserId !== this.#ownerId) return false;
    const answer = await pool.control(message.text, { dm: message.chat.kind === "dm" });
    if (!answer) return false;
    await this.say(message.chat, answer, message.chat.kind === "group" ? message.id : undefined);
    return true;
  }

  /**
   * 围观: in a group where nobody asked for words, the model may put a sticker on the message —
   * when no proactive reply was sent. No model call inside the cooldown after a reaction.
   */
  async #watchReact(message: InboundMessage) {
    const config = this.#deps.config.reactions;
    if (!config?.observe || !this.#deps.react) return;
    if (message.chat.kind !== "group" || !worthWatching(message.text)) return;
    const key = chatKey(message.chat);
    const last = this.#watchedAt.get(key) ?? 0;
    if (Date.now() - last < config.cooldownSec * 1000) return;
    // The message was logged before routing (#remember), so it is the last line.
    const lines = this.#deps.store.recentChat(key, watchLines).map((line) => `${line.isSelf ? "你" : line.speakerName}：${line.text}`);
    const keyword = await watcherReaction(this.#deps.model, lines).catch((error) => void log.warn("watch reaction failed", { error: String(error) }));
    if (keyword && (await this.#deps.react(message, keyword))) this.#watchedAt.set(key, Date.now());
  }

  /** Logs the line with its reply link, then lets memory extraction look at the window. */
  async #remember(message: InboundMessage) {
    this.#deps.store.appendChat(chatKey(message.chat), {
      speakerId: message.fromUserId.toString(),
      speakerName: await this.#deps.directory.userName(message.fromUserId),
      isSelf: false,
      text: message.text,
      at: message.createdAtMs,
      messageId: message.id,
      ...(message.quoted ? { replyTo: message.quoted.id } : {}),
    });
    void this.#learner.observe(message.chat);
    void this.#deps.secretary.people.learn(message.fromUserId);
  }

  async #chat(message: InboundMessage) {
    const { store } = this.#deps;
    const key = chatKey(message.chat);
    if (/别记(这个|了|住)/.test(message.text)) {
      const removed = store.forgetRecent(key, Date.now() - forgetWindowMs);
      this.#learner.skip(message.chat);
      await this.say(message.chat, removed > 0 ? "好，刚才的本鱼忘掉啦～" : "本鱼本来也没记什么～", message.id);
      return;
    }
    if (message.chat.kind === "dm" && /你记得我(什么|啥|哪些)/.test(message.text)) {
      const memories = store.aboutUser(message.fromUserId.toString());
      const text = memories.length === 0 ? "本鱼对你还没什么印象呢" : memories.map((memory) => `- ${memory.content}`).join("\n");
      await this.say(message.chat, text, message.id);
      return;
    }
    if (message.chat.kind === "dm" && message.fromUserId === this.#ownerId && /^(群列表|哪些群)$/.test(message.text.trim())) {
      const groups = this.#deps.config.sunny.groups;
      const lines = groups.map((group) => `- ${group.name}（${group.id}）· ${group.tone ?? "闲聊群"}${proactiveMode(group) === "free" ? " · 自由聊天" : ""}`);
      return this.say(message.chat, groups.length ? [`本鱼在 ${groups.length} 个群上班：`, ...lines, "在群里 @我 /init · /closeGroup · /setTone 工作群 · /freeChat on|off 来改。"].join("\n") : "本鱼还没在任何群上班，在群里 @我 /init");
    }
    if (message.chat.kind === "dm" && message.fromUserId === this.#ownerId) {
      const answer = await ownerMemoryCommand(message.text, store, this.#names, this.#deps.config.sunny.groups);
      if (answer) return this.say(message.chat, answer);
    }
    const scene = this.#turns.scene(message.chat, message.fromUserId);
    const compose = await this.#turns.compose(message.chat, scene, undefined, message);
    // A record tool already answered in the chat: the model may add nothing.
    if (compose.trim() === skipToken && this.#deps.secretary.actedOn(message.id)) return;
    // An empty answer to a direct question is a failure, not a choice to stay quiet.
    await this.#reply(message.chat, compose || stuckLine, message);
  }

  /**
   * One model answer out of the door: the reaction on the message, then the words — spoken when
   * the message was voice or the model asked with `[[voice]]` — then the sticker.
   */
  async #reply(chat: Chat, compose: string, message?: InboundMessage) {
    if (!compose) return;
    const reply = parseReply(compose);
    log.debug("composed", { id: message?.id, chars: compose.length, reaction: reply.reaction, sticker: reply.sticker, voice: reply.voice, replyChars: reply.text.length });
    if (reply.reaction && message) await this.#deps.react?.(message, reply.reaction);
    const replyTo = chat.kind === "group" ? message?.id : undefined;
    if (reply.text && !((message?.voice || reply.voice) && (await this.#speak(chat, reply.text)))) await this.say(chat, reply.text, replyTo);
    if (reply.sticker) await this.#sticker(chat, reply.sticker, reply.text ? undefined : replyTo);
  }

  /**
   * The words as a voice message, synthesized by the IM server. False when voice is off, the answer is
   * too long to listen to, or the voice path failed: the caller then writes it.
   */
  async #speak(chat: Chat, text: string): Promise<boolean> {
    const voice = this.#deps.config.voice;
    if (!voice?.replyWithVoice || text.length > voice.maxChars) return false;
    try {
      this.#log(chat, text, await this.#deps.sender.sendVoice(chat, text));
      return true;
    } catch (error) {
      log.warn("voice failed, falling back to text", { error: String(error) });
      return false;
    }
  }

  /** The fish's own line in the chat log: what it sees of itself next turn, and what a reply to it links to. */
  #log(chat: Chat, text: string, id: string, replyTo?: string) {
    this.#deps.store.appendChat(chatKey(chat), {
      speakerId: this.#deps.selfId.toString(),
      speakerName: "大肥鱼",
      isSelf: true,
      text,
      at: Date.now(),
      ...(id ? { messageId: id } : {}),
      ...(replyTo ? { replyTo } : {}),
    });
  }

  /** Sends a sticker by name and logs it as `[表情包：收到]`, so the model sees what it already sent. Unknown names are dropped. */
  async #sticker(chat: Chat, name: string, replyTo?: string) {
    const stickers = this.#deps.stickers;
    if (!stickers?.names.includes(name)) return log.debug("unknown sticker dropped", { name });
    this.#log(chat, `[表情包：${name}]`, await stickers.send(chat, name, replyTo), replyTo);
  }

  /**
   * Sends and logs one line. The sent id is kept, so someone replying to the fish continues
   * the same reply chain. Public for the Worker and GitHub layers, which speak on their own time.
   */
  async say(chat: Chat, text: string, replyTo?: string, mention: bigint[] = []) {
    this.#log(chat, text, await this.#deps.sender.send({ chat, text, replyTo, mention }), replyTo);
  }

  /** Message-triggered and scheduled turns share the same per-group budget and lock. */
  async #proactive(chat: Chat, now: Date, focus?: InboundMessage): Promise<boolean> {
    const { config, store } = this.#deps;
    const mode = this.#turns.proactiveMode(chat);
    if (chat.kind !== "group" || !this.#groups.has(chat.groupId.toString()) || mode === "off") return false;
    // Free chat only answers a message as it arrives, so it never speaks up late (no tick, and stale messages are dropped by the gate).
    if (mode === "free" && !focus) return false;
    // from === to is an empty quiet window: free chat talks around the clock.
    const policy = mode === "free" ? { ...config.proactive, enabled: true, cooldownMin: 0, dailyCap: freeChatDailyCap, quietHours: { from: "00:00", to: "00:00" } } : config.proactive;
    const key = chatKey(chat);
    if (this.#proactiveBusy.has(key)) return false;
    const activity = store.chatActivity(key);
    const attemptKey = `proactive.lastAttempt.${key}`;
    const dayKey = `proactive.day.${key}`;
    const countKey = `proactive.count.${key}`;
    const day = now.toDateString();
    const count = store.get(dayKey) === day ? Number(store.get(countKey) ?? 0) : 0;
    const gate = canSpeak({
      ...activity,
      lastSelf: Math.max(activity.lastSelf, Number(store.get(attemptKey) ?? 0)),
      selfToday: count,
    }, now, policy, Boolean(focus));
    if (!gate.ok || !activity.lastOther) return false;
    this.#proactiveBusy.add(key);
    // Even a skip or failure consumes the cooldown, so busy chats cannot hammer the model.
    store.set(attemptKey, String(now.getTime()));
    try {
      const scene = this.#turns.scene(chat, focus?.fromUserId ?? this.#deps.selfId);
      const line = await this.#turns.compose(chat, scene, mode === "free" ? freeChatInstruction : proactiveInstruction, focus);
      if (!line || line.includes(skipToken)) return false;
      // Switched off while the model was thinking.
      const still = this.#turns.proactiveMode(chat);
      if (!this.#groups.has(chat.groupId.toString()) || still === "off" || (still === "limited" && !config.proactive.enabled)) return false;
      store.set(dayKey, day);
      store.set(countKey, String(count + 1));
      await this.#reply(chat, line, focus);
      log.info("spoke proactively", { group: chat.groupId.toString() });
      return true;
    } catch (error) {
      log.error("proactive turn failed", { group: chat.groupId.toString(), error: String(error) });
      return false;
    } finally {
      this.#proactiveBusy.delete(key);
    }
  }

  /** Called every minute: the daily digest, GitHub polling, and every `proactive.tickSec` at most one proactive line per group. */
  async tick(now = new Date()) {
    const { config, store, secretary } = this.#deps;
    if (isDue(now, config.secretary.digestAt, store.get("digest.lastDay"))) {
      store.set("digest.lastDay", now.toDateString());
      await secretary.digest().catch((error) => log.error("digest failed", { error: String(error) }));
    }
    if (isWeeklyDue(now, config.secretary.weeklyAt, store.get("weekly.lastDay"))) {
      store.set("weekly.lastDay", now.toDateString());
      await secretary.weekly().catch((error) => log.error("weekly failed", { error: String(error) }));
    }
    await this.#deps.github?.tick(now.getTime());
    await this.#deps.pool?.tick();
    if (now.getTime() - this.#lastProactiveAt < config.proactive.tickSec * 1000) return;
    this.#lastProactiveAt = now.getTime();
    for (const group of config.sunny.groups) {
      const chat: Chat = { kind: "group", groupId: BigInt(group.id) };
      await this.#proactive(chat, now);
    }
  }
}
