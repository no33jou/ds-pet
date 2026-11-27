import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { dataDir, type Config, type Platform, type WorkKind } from "../config.ts";
import type { Model } from "../brain/deepseek.ts";
import type { Vision } from "../brain/vision.ts";
import { logger } from "../log.ts";
import type { Candidate, LoggedLine, ReportFile, Store } from "../memory/store.ts";
import type { Directory } from "../sunny/directory.ts";
import { chatKey, type InboundMessage } from "../sunny/inbound.ts";
import type { Sender } from "../sunny/sender.ts";
import { cardThread } from "../thread/ref.ts";
import { dryRunRecordId, type LarkBase, type RecordRef } from "./bitable.ts";
import { openuiCard, openuiMessage, openuiPreview, tasksSpec, type CardSpec } from "./openui.ts";
import { formatCard, formatPreview, kindLabel, otherKind, parseCardReply, parseConfirmReply, shownUserFields, type CardAction, type ConfirmReply } from "./cards.ts";
import type { GithubUser } from "../memory/store.ts";
import { People } from "./people.ts";
import { advanceStates, parseAdvance, parseAssignments, parsePlatforms, platformLabel, renderBoard, renderSplit, sharesTicket, splitInstruction, ticketGroups, type SplitTask } from "./requirements.ts";
import { prefilter } from "./prefilter.ts";
import { clip, composeDetail, withFileLogs } from "./report.ts";
import { Attachments } from "../sunny/attachments.ts";
import { fetchFile, humanSize, isText, logExcerpt, maxBytes, save, savePath, type FetchFile } from "./media.ts";
import { myTasks, renderTasks } from "./tasks.ts";

/** What a board view says: the text (also the chat model's tool result) and, for the owner DM, its card. */
type Shown = { text: string; card?: CardSpec };

const boardUnreadable = "多维表格这会儿读不出来，晚点再看～";

const log = logger("secretary");

type Extraction = {
  isWork: boolean;
  kind: WorkKind;
  title: string;
  detail: string;
  platforms: Platform[];
  priority: "P0" | "P1" | "P2";
  missing?: string[];
  steps?: string[];
  expected?: string;
  environment?: string;
  log?: string;
  /** [#n] numbers of the context lines about this same item. */
  sources?: number[];
  /** Who first raised it, as the context names them. */
  reporter?: string;
};

/** How far back a report's context reaches: the discussion that formed it, not the whole day. */
const contextWindowMs = 30 * 60 * 1000;
const contextLines = 30;
const maxDiscussion = 8;

/** What a requirement may lack; the fish asks for at most two of them, once. */
const askable: Record<string, string> = {
  背景: "为什么要做、给谁用？",
  验收标准: "做成什么样算完成？",
  平台: "哪些端要做（iOS / Android / Mac / Web / 后端）？",
};

type Draft = Omit<Candidate, "id" | "status" | "createdAt">;

const platforms: Platform[] = ["ios", "android", "mac", "web", "backend"];

const extractInstruction = `你是研发团队的秘书。判断这条群消息是不是在报告一个 bug，或者提出一个产品需求，并整理成工单。
返回 JSON：
{"isWork": bool, "kind": "bug"|"todo", "title": "不超过 30 字的标题", "detail": "补充说明，没有就空字符串",
 "platforms": ["ios"|"android"|"mac"|"web"|"backend"], "priority": "P0"|"P1"|"P2",
 "missing": ["背景"|"验收标准"|"平台"],
 "steps": ["复现步骤，原话里有才填，一步一条"], "expected": "期望的正确表现，原话没说就空字符串",
 "environment": "端 / 版本 / 机型 / 网络等，原话没说就空字符串",
 "log": "原话里粘贴的日志、报错、堆栈：逐字摘最关键的几行（报错类型、错误码、崩溃那一行和它上下几行），一行不改；没有就空字符串"}
detail 对 bug 只写现象本身（不重复标题、步骤、日志）；[截图内容] 是截图识别结果，判断时参考，不要抄进 log。
P0 = 这一版必须解决（主流程不通、看得见的 UI/交互错误、闪退、丢数据），P1 = 要做但可以晚一版，P2 = 小瑕疵；拿不准给 P1。
title 按团队写法：Bug 写「哪里 + 什么现象」一句话，需求写短名词短语。闲聊、玩笑、已经解决的问题 isWork=false。
platforms 只填说到的或能从上下文确定的端（机型、系统版本、截图里的界面都算）：「双端」= ios + android，「苹果端」= ios + mac；确定不了就空数组，不要猜成全平台。
missing 只对需求填：原话里确实没说清楚的项，说清楚了就不要列；bug 一律空数组。
输入是同一个群最近的聊天（时间顺序，[#n] 编号）。★ 标的那条是要整理的事，但它可能只是一句总结或指令：一件 bug / 需求往往是好几个人好几条消息说清楚的。
把上下文里说的是同一件事的消息合起来形成工单：标题、现象、平台、复现、期望、日志都从这些消息里找；无关的闲聊、别的事不要写进去。大肥鱼说的「记下了」「改给谁了」不是事实，不要当依据。
另外返回 "sources": [和这件事相关的消息编号，含 ★], "reporter": "最早提出这件事的人的名字（不是大肥鱼）"。
「主人的指令」里的指派人、平台、等级由程序处理，不要写进 detail。`;

const duplicateInstruction = `判断「新问题」和「已有条目」里的哪几条是同一个问题：同一现象或同一需求，而不仅是同一模块。措辞不同、端不同（iOS 上的和 Android 上的同一现象）也算同一个，端由程序另行处理。
返回 JSON：{"same": ["已有条目的编号，照抄，例如 SPB-0098 或 #12"]}，都不是就空数组。拿不准的不要列。`;

/** What the owner said about a report when asking for it to be recorded. */
export type Given = { platforms?: Platform[]; priority?: string; /** 「开发 alex，设计 Dana」 */ people?: string };

/** A draft cut down to one record's platforms, with what it was found to repeat. */
type Ticket = { draft: Draft; /** A card still waiting for the owner that says the same thing. */ pending?: number };

/** How long after showing a card in a DM an unquoted message may still be answering it. */
const cardAnswerWindowMs = 10 * 60 * 1000;

const mediaKeepMs = 7 * 24 * 60 * 60 * 1000;
/** Vision costs a call per picture; a report rarely needs more than the first few. */
const maxDescribed = 3;

const fileLabel = (file: ReportFile) => file.name ?? { image: "图片", video: "视频", file: "文件" }[file.kind];

/** 「spt12」「SPB-0098」 → `SPT-0012` / `SPB-0098`; undefined when it is not a record id. */
const normalizeId = (id: string) => {
  const match = /^\s*(SP[BT])-?(\d{1,5})\s*$/i.exec(id);
  return match ? `${match[1]!.toUpperCase()}-${match[2]!.padStart(4, "0")}` : undefined;
};

const startOfDay = (now: Date) => new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

/** The secretary: explicit capture, passive candidates for the owner, dedupe, queries, digest. */
export class Secretary {
  #config: Config;
  #store: Store;
  #model: Model;
  #base: LarkBase;
  #sender: Sender;
  #directory: Directory;
  #ownerId: bigint;
  /** undefined = not asked yet, null = lark-cli could not say. */
  #submitter: string | null | undefined;
  /** Sunny uid ↔ 飞书 open_id; also used by the GitHub watch to find who verifies a merged PR. */
  readonly people: People;
  /** Shared with the chat turn, which looks at the pictures it is asked about. */
  readonly held = new Attachments();
  /** Extraction's `missing`, by source message, until capture decides whether to ask. */
  #missing = new Map<string, string[]>();
  /** 拆分 waiting for 拆分通过; one at a time, in memory (a restart drops it, the owner just asks again). */
  #split: { parent: string; recordId: string; priority: string; tasks: SplitTask[] } | undefined;
  #vision?: Vision;
  #fetchFile: FetchFile;
  #mediaDir: string;
  /** The team's writing rules, appended to drafting prompts. */
  #skill: string;
  #selfId?: bigint;

  constructor(deps: {
    config: Config;
    store: Store;
    model: Model;
    base: LarkBase;
    sender: Sender;
    directory: Directory;
    /** Pictures are described only when present (config.vision); files are fetched and uploaded either way. */
    vision?: Vision;
    fetchFile?: FetchFile;
    mediaDir?: string;
    /** GitHub login → stable id, for the identity table. */
    githubUser?: (login: string) => Promise<GithubUser | undefined>;
    /** skills/sunny-base/SKILL.md body: how this team writes SPB / SPT. */
    skill?: string;
    /** The fish's own uid: a quoted line of its own is never the report's author. */
    selfId?: bigint;
  }) {
    this.#selfId = deps.selfId;
    this.#config = deps.config;
    this.#store = deps.store;
    this.#model = deps.model;
    this.#base = deps.base;
    this.#sender = deps.sender;
    this.#directory = deps.directory;
    this.#ownerId = BigInt(deps.config.owner.sunnyUserId);
    this.#vision = deps.vision;
    this.#fetchFile = deps.fetchFile ?? fetchFile;
    this.#mediaDir = deps.mediaDir ?? join(dataDir, "media");
    this.#skill = deps.skill ? `\n\n# 团队规范（以此为准）\n${deps.skill}` : "";
    this.people = new People({
      store: deps.store,
      base: deps.base,
      directory: deps.directory,
      say: (text) => this.#say(text),
      larkUserMap: deps.config.secretary.larkUserMap,
      githubUserMap: deps.config.secretary.githubUserMap,
      ownerUid: deps.config.owner.sunnyUserId,
      githubUser: deps.githubUser,
    });
  }

  #ownerChat() {
    return { kind: "dm", userId: this.#ownerId } as const;
  }

  /** Every picture, video and file in a watched chat; costs nothing until a report picks it up. */
  noteAttachments(message: InboundMessage) {
    this.held.note(message);
  }

  /**
   * `@大肥鱼 记个 bug`, optionally as a reply: the quoted message is the report. Nothing is written
   * yet: the draft becomes a pending card, previewed in the chat with every field it will fill, and
   * the owner answers it (`answerCard`). `given` is what the owner said about it — platforms,
   * priority, people — and outranks what the model read off the report. Returns the new card ids.
   */
  async capture(message: InboundMessage, work: WorkKind | "auto", given: Given = {}): Promise<number[]> {
    const source = message.quoted ?? { id: message.id, fromUserId: message.fromUserId, text: message.text };
    // Quoting: the command is separate from the report. Not quoting: the command is the report.
    const draft = await this.#draft(source, message.chat, work, message.quoted ? message : undefined);
    if (!draft) {
      await this.#sender.send({ chat: message.chat, text: "本鱼没看出这是 bug 还是需求，能再说具体点吗？", replyTo: message.id });
      return [];
    }
    if (given.platforms?.length) draft.platforms = given.platforms;
    if (given.priority) draft.priority = given.priority;
    const { assignees, missed } = given.people ? await this.#resolveAssignees(given.people, draft.kind) : { assignees: {}, missed: [] };
    draft.assignees = assignees;
    return this.#previewTickets(await this.#tickets(draft), message, missed);
  }

  /** One preview per record. Several means the report spans platforms that never share a record. */
  async #previewTickets(tickets: Ticket[], replyTo: InboundMessage, notes: string[] = []): Promise<number[]> {
    const split = tickets.length > 1 ? [`这件事按端分成 ${tickets.length} 张单（${tickets.map(({ draft }) => platformLabel(draft.platforms)).join("｜")}），各自确认`] : [];
    const ids: number[] = [];
    for (const { draft, pending } of tickets) {
      const waiting = pending === undefined ? [] : [`和待确认的 #${pending} 像是同一个，留一张就行`];
      const id = this.#newCard(draft);
      ids.push(id);
      await this.#preview(id, replyTo, [...split, ...waiting, ...notes]);
    }
    return ids;
  }

  /** Posts (or re-posts, after an edit) a card's preview as a reply, and makes that reply the card's Thread. */
  async #preview(cardId: number, replyTo: InboundMessage, notes: string[] = []) {
    const card = this.#store.candidate(cardId)!;
    const inOwnerDM = chatKey(replyTo.chat) === chatKey(this.#ownerChat());
    const text = (this.#openui(inOwnerDM) ? openuiPreview : formatPreview)(card, this.#base.table(card.kind), notes);
    const sent = await this.#sender.send({ chat: replyTo.chat, text, replyTo: replyTo.id });
    this.#store.linkThreadMessage(cardThread(card.id), sent, chatKey(replyTo.chat));
  }

  /** The owner's one-word answer to a preview (「确认」「取消」「2」). False when it is anything else: the chat model reads those. */
  async #onPreview(message: InboundMessage, cardId: number): Promise<boolean> {
    const card = this.#store.candidate(cardId);
    if (!card || card.status !== "pending" || message.fromUserId !== this.#ownerId) return false;
    const reply = parseConfirmReply(message.text, card.kind);
    if (!reply) return false;
    await this.answerCard(message, cardId, reply);
    return true;
  }

  /**
   * Acts on a pending card for the owner and answers in the chat; returns what happened, for the
   * chat model that asked (secretary/actions.ts). Undefined when there is nothing to act on.
   */
  async answerCard(message: InboundMessage, cardId: number, reply: ConfirmReply): Promise<string | undefined> {
    const card = this.#store.candidate(cardId);
    if (!card || card.status !== "pending" || message.fromUserId !== this.#ownerId) return undefined;
    const answer = (text: string) => this.#sender.send({ chat: message.chat, text, replyTo: message.id });
    const record = async (id: number) => {
      const ready = this.#store.candidate(id)!;
      const written = await this.#record(ready, ready.kind);
      this.#store.resolveCandidate(ready.id, "recorded");
      const dryRun = written.recordId === dryRunRecordId ? "（演练模式，未写入）" : "";
      await answer(`记下啦 ${written.publicId}：${ready.title}${dryRun}`);
      await this.#askMissing(ready, written, message.chat);
      return `#${id} 已写入 ${written.publicId}${dryRun}`;
    };
    // 「平台 iOS，开发 alex，确认」: edited, then recorded — unless the edit raised something the
    // owner has not seen yet: a name that did not resolve, a duplicate (or a split, below).
    const show = async (missed: string[]) => {
      if (reply.action === "edit" && reply.confirm && missed.length === 0 && !this.#store.candidate(card.id)!.duplicateOf) return record(card.id);
      await this.#preview(card.id, message, missed);
      return `#${card.id} 改好了，已重新出预览等主人确认${missed.length > 0 ? `；${missed.join("；")}` : ""}`;
    };
    switch (reply.action) {
      case "record":
        return record(card.id);
      case "ignore":
        this.#store.resolveCandidate(card.id, "ignored");
        await answer(`好，#${card.id} 作废了，没写进飞书`);
        return `#${card.id} 已作废`;
      case "merge": {
        const merged = await this.#merge(card);
        await answer(merged);
        return merged;
      }
      case "edit": {
        const kind = reply.kind ?? card.kind;
        // Switching tables keeps only the people whose column exists in the new one (指派人 ↔ 开发 carry over).
        const carried = kind === card.kind ? card.assignees : this.#carryAssignees(card, kind);
        const { assignees, missed } = reply.assignments ? await this.#resolveAssignees(reply.assignments, kind) : { assignees: {}, missed: [] };
        this.#store.updateCandidate(card.id, {
          kind,
          ...(reply.title ? { title: reply.title } : {}),
          ...(reply.priority ? { priority: reply.priority } : {}),
          assignees: { ...carried, ...assignees },
        });
        if (!reply.platforms) return show(missed);
        // New platforms: this card keeps the first group, the others get cards of their own, and
        // what each one repeats is judged again — an Android duplicate says nothing about iOS.
        const { id: _id, status: _status, createdAt: _createdAt, ...rest } = this.#store.candidate(card.id)!;
        const [own, ...others] = await this.#tickets({ ...rest, platforms: reply.platforms });
        const { platforms, duplicateOf, related } = own!.draft;
        this.#store.updateCandidate(card.id, { platforms, duplicateOf, related });
        if (others.length === 0) return show(missed);
        await this.#preview(card.id, message, missed);
        const ids = await this.#previewTickets(others, message, [`从 #${card.id} 按端分出来的`]);
        return `#${card.id} 改好了，按端另分出 ${ids.map((id) => `#${id}`).join("、")}，都已出预览等主人确认`;
      }
    }
  }

  /**
   * 状态推进 asked for by the chat model (secretary/actions.ts): the same permission as a Thread
   * reply — the owner, someone on the record, or QA. A move (or 「已经是」) is answered in the chat
   * (`sent`); anything else is only told to the model, which answers once.
   */
  async moveRecord(message: InboundMessage, id: string, state: string): Promise<{ sent: boolean; text: string }> {
    const publicId = normalizeId(id);
    if (!publicId) return { sent: false, text: `「${id}」不是记录编号（SPB-0123 / SPT-45）` };
    const kind: WorkKind = publicId.startsWith("SPT-") ? "todo" : "bug";
    const states = advanceStates(kind);
    if (!states.includes(state)) return { sent: false, text: `${kindLabel[kind]}只能推到：${states.join(" / ")}` };
    if (!(await this.#base.byPublicId(publicId))) return { sent: false, text: `没找到 ${publicId}` };
    const moved = await this.#advance(message, publicId, state);
    if (!moved) return { sent: false, text: `没有权限推 ${publicId}：只有主人、记录上的人和测试可以` };
    await this.#sender.send({ chat: message.chat, text: moved, replyTo: message.id });
    return { sent: true, text: moved };
  }

  /** A view of the board for the owner, sent to the owner's DM (a task list never lands in a group). */
  async showBoard(view: "mine" | "project" | "today" | "week" | "cards"): Promise<string> {
    const now = new Date();
    const text = (text: string): Shown => ({ text });
    const shown: () => Promise<Shown> = {
      mine: () => this.#boardSummary(),
      project: async () => text(await this.#projectBoard()),
      today: async () => text(this.#summary(startOfDay(now), "今天")),
      week: async () => text(this.#summary(startOfDay(now) - ((now.getDay() + 6) % 7) * 24 * 60 * 60 * 1000, "本周")),
      cards: async () => {
        const pending = this.#store.pendingCandidates();
        return text(pending.length === 0 ? "没有待处理的候选卡～" : pending.map((c) => `#${c.id} ${kindLabel[c.kind]} ${c.title}`).join("\n"));
      },
    }[view];
    const answer = await shown();
    await this.#say(answer.text, answer.card);
    return answer.text;
  }

  /** 拆需求: propose a split of a requirement, or apply / drop the one waiting. Proposals go to the owner's DM. */
  async splitRecord(action: "propose" | "apply" | "cancel", id?: string): Promise<string> {
    let answer: string;
    if (action === "propose") {
      const publicId = id ? normalizeId(id) : undefined;
      if (!publicId?.startsWith("SPT-")) return "只有需求（SPT-xxxx）能拆";
      answer = await this.#proposeSplit(publicId);
    } else if (action === "apply") answer = await this.#applySplit();
    else answer = this.#split ? ((this.#split = undefined), "拆分作废了") : "没有待确认的拆分";
    await this.#say(answer);
    return answer;
  }

  /** Pending cards, newest first: what the chat model may act on. */
  pendingCards(limit = 5): Candidate[] {
    return this.#store.pendingCandidates().sort((a, b) => b.id - a.id).slice(0, limit);
  }

  /** Field names a card of this kind shows for people (开发 / PM / 设计, or 指派人). */
  peopleFields(kind: WorkKind): string[] {
    return shownUserFields(this.#base.table(kind));
  }

  /**
   * The pending card a message answers: the card it quotes, else — in a DM — the card the fish just
   * showed there (≤10 min, nothing said since): 「平台 iOS，开发 alex，确认」 is rarely sent as a reply.
   */
  cardAnswered(message: InboundMessage): number | undefined {
    const cardOf = (thread?: string) => {
      const id = /^card:(\d+)$/.exec(thread ?? "")?.[1];
      return id && this.#store.candidate(Number(id))?.status === "pending" ? Number(id) : undefined;
    };
    if (message.quoted?.id) return cardOf(this.#store.threadForMessage(message.quoted.id));
    if (message.chat.kind !== "dm") return undefined;
    const key = chatKey(message.chat);
    const shown = this.#store.lastThreadLink(key);
    if (!shown || (message.createdAtMs || Date.now()) - shown.at > cardAnswerWindowMs) return undefined;
    const spoke = this.#store.recentChat(key, 5).findLast((line) => line.isSelf);
    return spoke && spoke.at > shown.at ? undefined : cardOf(shown.threadId);
  }

  /** Messages a record tool already answered in the chat (bounded): the model may stay quiet after them. */
  #acted = new Set<string>();
  noteActed(messageId: string) {
    this.#acted.add(messageId);
    if (this.#acted.size > 200) this.#acted.delete(this.#acted.values().next().value!);
  }
  actedOn(messageId: string): boolean {
    return this.#acted.has(messageId);
  }

  isOwner(userId: bigint): boolean {
    return userId === this.#ownerId;
  }

  #carryAssignees(card: Candidate, kind: WorkKind): Candidate["assignees"] {
    const from = this.#base.table(card.kind).assigneeField;
    const to = this.#base.table(kind);
    const allowed = new Set(shownUserFields(to));
    const carried = Object.entries(card.assignees).flatMap(([field, users]): [string, typeof users][] => {
      const target = field === from ? to.assigneeField : field;
      return target && allowed.has(target) ? [[target, users]] : [];
    });
    return Object.fromEntries(carried);
  }

  /**
   * 需求澄清: one round of at most two questions, as a reply to the report. The question joins the
   * record's Thread, so answering it (a reply) lands in `onThread`, which appends the answer.
   * Recorded first and asked after: a missing detail never blocks the record.
   */
  async #askMissing(draft: Draft, record: RecordRef, chat: InboundMessage["chat"]) {
    const questions = (this.#missing.get(draft.sourceMessageId) ?? []).map((item) => askable[item]).filter(Boolean).slice(0, 2);
    this.#missing.delete(draft.sourceMessageId);
    if (draft.kind !== "todo" || questions.length === 0 || record.recordId === dryRunRecordId) return;
    const text = `${record.publicId} 还差点信息，回复这条补一下：\n${questions.map((question, index) => `${index + 1}. ${question}`).join("\n")}`;
    const asked = await this.#sender.send({ chat, text, replyTo: draft.sourceMessageId });
    this.#store.linkThreadMessage(record.publicId, asked, draft.sourceChat);
    this.#store.set(`clarify:${record.publicId}`, asked);
  }

  /**
   * A message on a record's Thread that the secretary acts on: an answer to its clarifying
   * question, or a status move (「SPT-12 开始做了」). True when handled; the Thread still keeps the event.
   */
  async onThread(message: InboundMessage, threadId: string): Promise<boolean> {
    const card = /^card:(\d+)$/.exec(threadId);
    if (card) return this.#onPreview(message, Number(card[1]));
    const asked = this.#store.get(`clarify:${threadId}`);
    if (asked && message.quoted?.id === asked) {
      this.#store.set(`clarify:${threadId}`, "answered");
      await this.#append(threadId, `补充（${await this.#directory.userName(message.fromUserId)}）：${message.text}`);
      await this.#sender.send({ chat: message.chat, text: `收到，补进 ${threadId} 了`, replyTo: message.id });
      return true;
    }
    const reply = await this.#advance(message, threadId);
    if (!reply) return false;
    await this.#sender.send({ chat: message.chat, text: reply, replyTo: message.chat.kind === "group" ? message.id : undefined });
    return true;
  }

  /** 状态推进. Only the owner, or someone on the record (指派人 / 开发 / PM / 设计 / 提交人) or in 测试. */
  async #advance(message: InboundMessage, threadId: string, given?: string): Promise<string | undefined> {
    const kind: WorkKind | undefined = threadId.startsWith("SPT-") ? "todo" : threadId.startsWith("SPB-") ? "bug" : undefined;
    const target = kind && (given ?? parseAdvance(message.text, kind));
    if (!kind || !target) return undefined;
    const found = await this.#base.byPublicId(threadId);
    if (!found) return `没找到 ${threadId}`;
    const uid = message.fromUserId.toString();
    const larkId = this.people.larkOf(uid);
    const qa = Object.values(this.#config.secretary.qa ?? {}).flat();
    const onRecord = Boolean(larkId) && Object.values(found.record.people).some((users) => users.some((user) => user.id === larkId));
    if (message.fromUserId !== this.#ownerId && !onRecord && !qa.includes(uid)) {
      // Silent: from someone not on the record, 「又复现了」 is a report, not an order — answering it is noise.
      log.info("status move not allowed", { threadId, by: uid, bound: Boolean(larkId), target });
      return undefined;
    }
    if (found.record.status === target) return `${threadId} 已经是「${target}」了`;
    const table = this.#base.table(kind);
    await this.#base.update(kind, found.record.recordId, { [table.statusField]: [target] });
    const dryRun = this.#config.secretary.dryRun ? "（演练模式，未写入）" : "";
    log.info("status moved", { threadId, from: found.record.status, to: target, by: uid, dryRun: Boolean(dryRun) });
    return `${threadId} ${found.record.status || "?"} → ${target}${dryRun}`;
  }

  /** Long-text append, never an overwrite: the same rule as 合并. */
  async #append(publicId: string, addition: string) {
    const found = await this.#base.byPublicId(publicId);
    if (!found) return;
    const table = this.#base.table(found.kind);
    const field = table.detailField ?? table.titleField;
    const current = table.detailField ? found.record.detail : found.record.title;
    await this.#base.update(found.kind, found.record.recordId, { [field]: `${current}\n\n${addition}` });
  }

  /** Passive detection: prefilter, model, then a card to the owner. Never speaks in the group. */
  async observe(message: InboundMessage) {
    if (prefilter(message.text).length === 0 || this.#store.isCaptured(message.id)) return;
    const draft = await this.#draft({ id: message.id, fromUserId: message.fromUserId, text: message.text }, message.chat, "auto");
    if (!draft) return;
    for (const { draft: ticket, pending } of await this.#tickets(draft)) {
      // The owner already holds a card for this: a second one is noise, not information.
      if (pending !== undefined) log.info("already carded", { card: pending, messageId: message.id });
      else await this.#dmCard(this.#newCard(ticket));
    }
  }

  /**
   * A new candidate card is also a Thread: replies to the message that
   * produced it land on the card instead of being re-judged.
   */
  #newCard(draft: Draft): number {
    const id = this.#store.addCandidate(draft);
    this.#store.linkThreadMessage(cardThread(id), draft.sourceMessageId, draft.sourceChat);
    return id;
  }

  /**
   * The owner's DM commands that need no model: the people map (「绑定 30003 张三」) and a card
   * option number (「1」「#7 3」). Everything else — board, status, split — is the chat model's,
   * through the tools in secretary/actions.ts.
   */
  async handleOwnerDm(text: string): Promise<boolean> {
    const peopleReply = await this.people.handleOwnerDm(text);
    if (peopleReply) {
      await this.#say(peopleReply);
      return true;
    }
    const reply = parseCardReply(text);
    if (!reply) return false;
    await this.#resolveCard(reply.cardId, reply.action);
    return true;
  }

  /** 「我的任务」: both boards, filtered to whoever lark-cli is signed in as. */
  async #boardSummary(): Promise<Shown> {
    const who = await this.#base.whoAmI();
    if (!who) return { text: "读不到飞书身份，先跑一下 `lark-cli auth login`。" };
    const tasks = await myTasks(this.#base, this.#config, who.openId).catch((error) => {
      log.warn("board summary failed", { error: String(error) });
      return undefined;
    });
    if (!tasks) return { text: boardUnreadable };
    return { text: renderTasks(tasks), card: tasksSpec(tasks) };
  }

  /** 看板: open and waiting-for-acceptance records on both tables. */
  async #projectBoard(): Promise<string> {
    try {
      const boards = await Promise.all(
        (["todo", "bug"] as const).map(async (kind) => {
          const table = this.#base.table(kind);
          const records = await this.#base.listByStates(kind, [...table.activeStates, ...(table.reviewStates ?? [])]);
          return { label: kindLabel[kind], records, assigneeField: table.assigneeField };
        }),
      );
      return renderBoard(boards);
    } catch (error) {
      log.warn("project board failed", { error: String(error) });
      return boardUnreadable;
    }
  }

  async #proposeSplit(parent: string): Promise<string> {
    const found = await this.#base.byPublicId(parent);
    if (!found) return `没找到 ${parent}`;
    const title = found.record.title.split("\n")[0]!;
    const answer = await this.#model.completeJSON<{ tasks?: { title?: string; platform?: string | null }[] }>([
      { role: "system", content: splitInstruction + this.#skill },
      { role: "user", content: `${title}\n${found.record.detail}`.slice(0, 3000) },
    ], { tag: "split" });
    const tasks: SplitTask[] = (answer.tasks ?? [])
      .filter((task) => task.title)
      .slice(0, 6)
      .map((task) => ({ title: task.title!.slice(0, 60), platform: platforms.includes(task.platform as Platform) ? (task.platform as Platform) : null }));
    if (tasks.length === 0) return `${parent} 本鱼拆不出来，可能本来就够小了`;
    this.#split = { parent, recordId: found.record.recordId, priority: found.record.priority, tasks };
    return renderSplit(parent, title, tasks);
  }

  /** Child requirements under 父记录; each is an ordinary record (dry run prints them). */
  async #applySplit(): Promise<string> {
    const split = this.#split;
    if (!split) return "没有待确认的拆分";
    this.#split = undefined;
    const table = this.#base.table("todo");
    const created: string[] = [];
    for (const task of split.tasks) {
      const fields: Record<string, unknown> = {
        [table.titleField]: task.title,
        [table.statusField]: [table.initialStatus],
        ...(split.priority ? { [table.priorityField]: [split.priority] } : {}),
        ...(task.platform && table.platforms[task.platform] ? { [table.platformField]: [table.platforms[task.platform]] } : {}),
        ...(table.detailField ? { [table.detailField]: `拆自 ${split.parent}` } : {}),
        // Link cells are `[{id}]` (lark-cli base cell contract; read back the same way from 父记录).
        ...(table.parentField ? { [table.parentField]: [{ id: split.recordId }] } : {}),
      };
      const record = await this.#base.create("todo", fields);
      created.push(record.publicId);
    }
    log.info("split", { parent: split.parent, created });
    const dryRun = this.#config.secretary.dryRun ? "（演练模式，未写入）" : "";
    return `${split.parent} 拆好了：${created.join(" ")}${dryRun}`;
  }

  /** Weekly: this week's intake plus the whole board. */
  async weekly() {
    const now = new Date();
    const monday = startOfDay(now) - ((now.getDay() + 6) % 7) * 24 * 60 * 60 * 1000;
    await this.#say(`📊 周报\n${this.#summary(monday, "本周")}\n\n${await this.#projectBoard()}`);
  }

  async digest() {
    this.#pruneMedia();
    const pending = this.#store.pendingCandidates().length;
    const text = `${this.#summary(startOfDay(new Date()), "今天")}${pending > 0 ? `\n还有 ${pending} 张候选卡等你处理，回复「候选」查看。` : ""}`;
    await this.#say(`📋 日报\n${text}`);
  }

  // MARK: internals

  /** Downloaded files stay a week: long enough for a card to be decided, then the record holds its own copy. */
  #pruneMedia(now = Date.now()) {
    try {
      for (const name of readdirSync(this.#mediaDir)) {
        const path = join(this.#mediaDir, name);
        if (now - statSync(path).mtimeMs > mediaKeepMs) rmSync(path, { recursive: true, force: true });
      }
    } catch {
      // No media directory yet.
    }
  }

  /**
   * The discussion a report sits in: the chat's last lines within half an hour
   * of it, the report itself always among them (★). `command` — the owner's 「记录…」 — is left out:
   * it is given to the model on its own.
   */
  #context(source: { id: string; fromUserId: bigint; text: string }, chat: InboundMessage["chat"], command?: InboundMessage): LoggedLine[] {
    const key = chatKey(chat);
    const end = command?.createdAtMs || Date.now();
    const anchorAt = this.#store.chatLine(key, source.id)?.at ?? end;
    const span = this.#store.chatBetween(key, anchorAt - contextWindowMs, end, 500).filter((line) => line.messageId !== command?.id);
    // Centred on the report: what led up to it and what was said after, however busy the chat got.
    const at = span.findIndex((line) => line.messageId === source.id);
    const half = Math.floor(contextLines / 2);
    const lines = at >= 0 ? span.slice(Math.max(0, at - half), at + half + 1) : span.slice(-contextLines);
    const until = anchorAt;
    if (at >= 0) return lines;
    // Quoted from before the window (or never logged): it still leads.
    const quoted: LoggedLine = {
      id: 0, speakerId: source.fromUserId.toString(), speakerName: "", isSelf: source.fromUserId === this.#selfId, text: source.text, at: until, messageId: source.id,
    };
    return [quoted, ...lines];
  }

  async #draft(
    source: { id: string; fromUserId: bigint; text: string },
    chat: InboundMessage["chat"],
    work: WorkKind | "auto",
    command?: InboundMessage,
  ): Promise<Draft | undefined> {
    const hint = work === "auto" ? "" : `\n（明确说了这是${kindLabel[work]}。）`;
    const lines = this.#context(source, chat, command);
    const nameOf = async (line: LoggedLine) => (line.isSelf ? "大肥鱼" : line.speakerName || (await this.#directory.userName(BigInt(line.speakerId))));
    const numbered = await Promise.all(
      lines.map(async (line, index) => `${line.messageId === source.id ? "★" : ""}[#${index + 1}] ${await nameOf(line)}：${line.text}`),
    );
    let files: ReportFile[] = this.held.pick(source, chatKey(chat)).map(({ kind, url, name, size, mime, messageId, index }) => ({
      kind, url, size: size ?? 0, messageId, index, ...(name ? { name } : {}), ...(mime ? { mime } : {}),
    }));
    // Only pictures are fetched now, and only to be recognized; every other file waits for a write.
    const screenshots = await this.#recognize(files);
    const shown = screenshots.map((text, index) => `\n\n[截图内容 ${index + 1}]\n${text}`).join("");
    const others = files.filter((file) => file.kind !== "image").map((file) => fileLabel(file));
    const listed = others.length > 0 ? `\n\n[一起发来的文件：${others.join("、")}（还没打开）]` : "";
    const extraction = await this.#model.completeJSON<Partial<Extraction>>([
      { role: "system", content: extractInstruction + this.#skill },
      {
        role: "user",
        content: [
          `## 上下文\n${numbered.join("\n")}${shown}${listed}`,
          ...(command ? [`## 主人的指令\n${command.text}`] : []),
          hint.trim(),
        ].filter(Boolean).join("\n\n"),
      },
    ], { tag: "report" });
    if (!extraction.isWork || !extraction.title) return undefined;
    // The lines the model tied to this item, oldest first; the report itself always counts.
    const related = lines.filter((line, index) => line.messageId === source.id || (extraction.sources ?? []).includes(index + 1));
    const people = related.filter((line) => !line.isSelf);
    const named = people.find((line) => line.speakerName && line.speakerName === extraction.reporter?.trim());
    const first = named ?? people[0];
    // Nobody in the context raised it (only the fish's own lines): it is the owner's ask, never the fish's.
    const reporter = first
      ? { id: first.messageId ?? source.id, fromUserId: BigInt(first.speakerId), text: first.text }
      : command && source.fromUserId === this.#selfId
        ? { id: source.id, fromUserId: command.fromUserId, text: source.text }
        : source;
    if (files.length === 0 && reporter.id !== source.id) {
      files = this.held.pick(reporter, chatKey(chat)).map(({ kind, url, name, size, mime, messageId, index }) => ({
        kind, url, size: size ?? 0, messageId, index, ...(name ? { name } : {}), ...(mime ? { mime } : {}),
      }));
    }
    const discussion = await Promise.all(
      people.filter((line) => line !== first).slice(0, maxDiscussion).map(async (line) => `- ${await nameOf(line)}：${clip(line.text, 120)}`),
    );
    if (extraction.missing?.length) this.#missing.set(reporter.id, extraction.missing);
    const kind: WorkKind = work === "auto" ? (extraction.kind === "todo" ? "todo" : "bug") : work;
    // The model's reading first; when it named none, the platform words in the lines it tied to this item.
    const read = (extraction.platforms ?? []).filter((p): p is Platform => platforms.includes(p));
    return {
      kind,
      title: extraction.title,
      // 日志 here only from the words; log files are read when the record is written.
      detail: [composeDetail(
        kind,
        extraction,
        reporter.text,
        screenshots.join("\n"),
        files.map((file) => `${fileLabel(file)}${file.size ? `（${humanSize(file.size)}${file.size > maxBytes[file.kind] ? "，太大不下载" : ""}）` : ""}`).join("、"),
      ), discussion.length > 0 ? `相关讨论：\n${discussion.join("\n")}` : ""].filter(Boolean).join("\n\n"),
      platforms: read.length > 0 ? read : parsePlatforms(related.map((line) => line.text).join("\n")),
      // Unsure is P1, as the skill says; the owner adjusts on the card.
      priority: ["P0", "P1", "P2"].includes(extraction.priority ?? "") ? extraction.priority! : "P1",
      quote: reporter.text,
      sourceChat: chatKey(chat),
      sourceMessageId: reporter.id,
      reporterId: reporter.fromUserId.toString(),
      reporterName: await this.#directory.userName(reporter.fromUserId),
      duplicateOf: null,
      related: [],
      attachments: files,
      assignees: {},
    };
  }

  /** The first pictures, fetched and described; each gets its `path`. Nothing at all without vision. */
  async #recognize(files: ReportFile[]): Promise<string[]> {
    const vision = this.#vision;
    if (!vision) return [];
    const described: string[] = [];
    for (const file of files.filter((item) => item.kind === "image").slice(0, maxDescribed)) {
      const fetched = await this.#download(file);
      if (!fetched) continue;
      const description = await vision.describe(fetched.bytes, fetched.mime || "image/jpeg").catch((error) => {
        log.warn("vision failed", { messageId: file.messageId, error: String(error) });
        return "";
      });
      if (description) described.push(description);
    }
    return described;
  }

  /** Fetch one file into the media folder under its own name. Undefined when too big or unreachable. */
  async #download(file: ReportFile): Promise<{ bytes: Uint8Array; mime: string } | undefined> {
    if (file.size > maxBytes[file.kind]) return undefined;
    try {
      const { bytes, mime: served } = await this.#fetchFile(file.url, maxBytes[file.kind]);
      const mime = served || file.mime || "";
      file.path = savePath(this.#mediaDir, file.messageId, file.index, file, mime);
      file.name ??= basename(file.path);
      file.size = bytes.length;
      save(file.path, bytes);
      log.info("attachment downloaded", { messageId: file.messageId, kind: file.kind, bytes: bytes.length });
      return { bytes, mime };
    } catch (error) {
      log.warn("attachment unreachable", { messageId: file.messageId, kind: file.kind, error: String(error) });
      return undefined;
    }
  }

  /**
   * A write is about to happen: fetch whatever is still only a URL and read text logs. Returns the
   * files that are now on disk, the log excerpts for the body, and what could not be fetched.
   */
  async #fetchForWrite(files: ReportFile[]): Promise<{ ready: ReportFile[]; logs: { name: string; excerpt: string }[]; failed: string[] }> {
    const ready: ReportFile[] = [];
    const logs: { name: string; excerpt: string }[] = [];
    const failed: string[] = [];
    for (const file of files) {
      if (file.size > maxBytes[file.kind]) continue; // already said 太大不下载 in 附件
      if (file.path && existsSync(file.path)) {
        ready.push(file);
        continue;
      }
      const fetched = await this.#download(file);
      if (!fetched) {
        failed.push(fileLabel(file));
        continue;
      }
      ready.push(file);
      if (file.kind === "file" && isText(file.name ?? "", fetched.mime, fetched.bytes)) {
        logs.push({ name: fileLabel(file), excerpt: logExcerpt(new TextDecoder().decode(fetched.bytes), 30, 3000).excerpt });
      }
    }
    return { ready, logs, failed };
  }

  /**
   * A draft → the records it becomes: one per platform group, each checked
   * against what is already there. The same issue on a platform that shares its record is a
   * duplicate (合并); on another platform it is a separate record, named as related.
   */
  async #tickets(draft: Draft): Promise<Ticket[]> {
    const same = await this.#sameAs(draft);
    return ticketGroups(draft.platforms).map((group) => {
      const here = same.records.filter((record) => sharesTicket(record.platforms, group));
      // A record that names this platform beats one that names none.
      const duplicate = here.find((record) => record.platforms.length > 0) ?? here[0];
      const elsewhere = same.records.filter((record) => !here.includes(record));
      const pending = same.cards.find((card) => sharesTicket(card.platforms, group));
      return {
        draft: {
          ...draft,
          platforms: group,
          duplicateOf: duplicate?.publicId ?? null,
          related: elsewhere.map((record) => `${record.publicId}（${platformLabel(record.platforms)}）`),
        },
        ...(pending ? { pending: pending.id } : {}),
      };
    });
  }

  /**
   * What already says the same thing: open and waiting-for-acceptance records of this table, and
   * cards the owner has not answered yet. The model reads every one of them, so a duplicate is not
   * missed because its title uses other words; platforms are sorted out by the caller.
   */
  async #sameAs(draft: Draft): Promise<{ records: RecordRef[]; cards: Candidate[] }> {
    const table = this.#base.table(draft.kind);
    const records = await this.#base.listByStates(draft.kind, [...table.activeStates, ...(table.reviewStates ?? [])]).catch((error) => {
      log.warn("dedupe read failed", { error: String(error) });
      return [];
    });
    const cards = this.#store.pendingCandidates().filter((card) => card.kind === draft.kind && card.sourceMessageId !== draft.sourceMessageId);
    if (records.length + cards.length === 0) return { records: [], cards: [] };
    const existing = [
      ...records.map((record) => `${record.publicId} [${platformLabel(record.platforms)}] ${record.status}：${clip(record.title.split("\n")[0]!, 80)}`),
      ...cards.map((card) => `#${card.id} [${platformLabel(card.platforms)}] 待确认：${clip(card.title, 80)}`),
    ].join("\n");
    // A dedupe that cannot be judged is no reason to lose the report: it goes on as new.
    const verdict = await this.#model.completeJSON<{ same?: unknown }>([
      { role: "system", content: duplicateInstruction },
      { role: "user", content: `新问题 [${platformLabel(draft.platforms)}]：${draft.title}\n${clip(draft.detail, 600)}\n\n已有条目：\n${existing}` },
    ], { tag: "dedupe" }).catch((error): { same?: unknown } => {
      log.warn("dedupe judgement failed", { error: String(error) });
      return {};
    });
    const same = new Set(Array.isArray(verdict.same) ? verdict.same.map(String) : []);
    return { records: records.filter((record) => same.has(record.publicId)), cards: cards.filter((card) => same.has(`#${card.id}`)) };
  }

  /** 提交人: an explicit mapping wins, otherwise whoever `lark-cli` is signed in as. */
  async #defaultSubmitter(): Promise<string | undefined> {
    if (this.#config.secretary.submitter) return this.#config.secretary.submitter;
    if (this.#submitter === undefined) this.#submitter = (await this.#base.whoAmI())?.openId ?? null;
    return this.#submitter ?? undefined;
  }

  #fields(draft: Draft, kind: WorkKind, submitter?: string): Record<string, unknown> {
    const table = this.#base.table(kind);
    const source = `来源：${this.#sourceName(draft.sourceChat)} · ${draft.reporterName} · ${new Date().toLocaleString("zh-CN", { hour12: false })}`;
    // With a 日志 block the quote is mostly that log again: keep only its head.
    const quote = clip(draft.quote, draft.detail.includes("```") ? 120 : undefined);
    const related = draft.related.length > 0 ? `其他端的同一问题：${draft.related.join("、")}` : "";
    const body = [draft.detail, related, `原话：「${quote}」\n${source}`].filter(Boolean).join("\n\n");
    const fields: Record<string, unknown> = {
      [table.statusField]: [table.initialStatus],
      [table.priorityField]: [draft.priority],
    };
    const mapped = draft.platforms.map((p) => table.platforms[p]).filter((name): name is string => Boolean(name));
    if (mapped.length > 0) fields[table.platformField] = mapped;
    if (table.detailField) {
      fields[table.titleField] = draft.title;
      fields[table.detailField] = body;
    } else {
      fields[table.titleField] = `${draft.title}\n\n${body}`;
    }
    const reporterOpenId = this.people.larkOf(draft.reporterId) ?? submitter;
    if (table.reporterField && reporterOpenId) fields[table.reporterField] = [{ id: reporterOpenId }];
    // Only columns this table has: a card recorded as the other kind may carry the old table's people.
    const userFields = new Set(shownUserFields(table));
    for (const [field, users] of Object.entries(draft.assignees)) {
      if (userFields.has(field) && users.length > 0) fields[field] = users.map((user) => ({ id: user.id }));
    }
    return fields;
  }

  /** 「指派人 Dana，开发 bob」 → this table's user columns, and what could not be placed. Names are resolved, never guessed. */
  async #resolveAssignees(text: string, kind: WorkKind): Promise<{ assignees: Candidate["assignees"]; missed: string[] }> {
    const table = this.#base.table(kind);
    const userFields = new Set(shownUserFields(table));
    const fieldFor = (role: string) =>
      userFields.has(role) ? role : role === "产品" && userFields.has("PM") ? "PM" : ["指派人", "指派给", "负责人", "开发"].includes(role) ? table.assigneeField : undefined;
    const assignees: Candidate["assignees"] = {};
    const missed: string[] = [];
    for (const { role, name } of parseAssignments(text)) {
      const field = fieldFor(role);
      const openId = field ? await this.people.resolve(name) : undefined;
      if (!field || !openId) {
        missed.push(field ? `没对上飞书里的「${name}」，${field}没填` : `${kindLabel[kind]}表没有「${role}」这一栏`);
        continue;
      }
      const users = (assignees[field] ??= []);
      if (!users.some((user) => user.id === openId)) users.push({ id: openId, name });
    }
    return { assignees, missed };
  }

  async #record(draft: Draft, kind: WorkKind): Promise<RecordRef> {
    // Writing is what earns the download: files come down now, logs join the body, all go up after.
    const { ready, logs, failed } = await this.#fetchForWrite(draft.attachments);
    const written = { ...draft, detail: withFileLogs(draft.detail, logs, failed) };
    const record = await this.#base.create(kind, this.#fields(written, kind, await this.#defaultSubmitter()));
    if (record.recordId !== dryRunRecordId) {
      this.#store.addWorkItem({
        publicId: record.publicId,
        recordId: record.recordId,
        kind,
        title: draft.title,
        sourceChat: draft.sourceChat,
        sourceMessageId: draft.sourceMessageId,
        reporterId: draft.reporterId,
        createdAt: Date.now(),
      });
      // The report that produced the record opens its Thread.
      this.#store.linkThreadMessage(record.publicId, draft.sourceMessageId, draft.sourceChat);
    }
    await this.#upload(kind, record, ready);
    log.info("recorded", { kind, publicId: record.publicId, dryRun: record.recordId === dryRunRecordId });
    return record;
  }

  /** Pictures and videos to attachmentField, other files to fileField (or attachmentField when the table has one only). */
  async #upload(kind: WorkKind, record: Pick<RecordRef, "recordId" | "publicId">, files: ReportFile[]) {
    const table = this.#base.table(kind);
    for (const file of files) {
      const field = file.kind === "file" ? (table.fileField ?? table.attachmentField) : table.attachmentField;
      if (!field || !file.path) continue;
      await this.#base
        .uploadAttachment(kind, record.recordId, field, file.path)
        .catch((error) => log.warn("attachment upload failed", { publicId: record.publicId, field, file: file.name, error: String(error) }));
    }
  }

  async #resolveCard(cardId: number | undefined, action: CardAction) {
    const card = cardId === undefined ? this.#store.latestPendingCandidate() : this.#store.candidate(cardId);
    if (!card || card.status !== "pending") {
      await this.#say(cardId === undefined ? "没有待处理的候选卡～" : `#${cardId} 不存在或已经处理过了`);
      return;
    }
    switch (action) {
      case "record":
      case "record-as-other": {
        const kind = action === "record" ? card.kind : otherKind(card.kind);
        const record = await this.#record(card, kind);
        this.#store.resolveCandidate(card.id, "recorded");
        await this.#say(`#${card.id} 已记为${kindLabel[kind]} ${record.publicId}`);
        return;
      }
      case "ignore":
        this.#store.resolveCandidate(card.id, "ignored");
        await this.#say(`#${card.id} 已忽略`);
        return;
      case "merge":
        await this.#say(await this.#merge(card));
        return;
    }
  }

  async #merge(card: Candidate): Promise<string> {
    if (!card.duplicateOf) {
      return `#${card.id} 没有可以合并的条目`;
    }
    const found = await this.#base.byPublicId(card.duplicateOf);
    if (!found) {
      return `没找到 ${card.duplicateOf}，回「确认」单独记一条？`;
    }
    const table = this.#base.table(found.kind);
    // Append the new report to the long-text field instead of overwriting what is there.
    const field = table.detailField ?? table.titleField;
    const current = table.detailField ? found.record.detail : found.record.title;
    const addition = `\n\n+1 ${card.reporterName}（${this.#sourceName(card.sourceChat)}）：「${card.quote}」`;
    await this.#base.update(found.kind, found.record.recordId, { [field]: current + addition });
    // Merging is a write too: this report's files join the existing record.
    const { ready } = await this.#fetchForWrite(card.attachments);
    await this.#upload(found.kind, found.record, ready);
    this.#store.resolveCandidate(card.id, "merged");
    return `#${card.id} 已合并到 ${card.duplicateOf}`;
  }

  #summary(since: number, label: string): string {
    const items = this.#store.workItemsSince(since);
    const cards = this.#store.candidatesSince(since);
    const touched = this.#store.threadsTouchedSince(since);
    const count = (kind: WorkKind) => items.filter((item) => item.kind === kind).length;
    const lines = items.map((item) => `- ${item.publicId} ${item.title}`);
    return [
      `${label}记了 ${count("bug")} 个 Bug、${count("todo")} 个需求，被动识别 ${cards.length} 条候选。`,
      ...lines,
      ...(touched.length > 0 ? [`有动静的条目：${touched.slice(0, 5).join(" ")}${touched.length > 5 ? " …" : ""}`] : []),
    ].join("\n");
  }


  #sourceName(sourceChat: string): string {
    const [kind, id] = sourceChat.split(":");
    return kind === "group" && id ? this.#directory.groupName(BigInt(id)) : "私聊";
  }

  /** OpenUI cards only where only the owner reads them (docs: src/secretary/openui.ts). */
  #openui(inOwnerDM: boolean): boolean {
    return inOwnerDM && this.#config.secretary.openuiCards === true;
  }

  async #dmCard(id: number) {
    const card = this.#store.candidate(id);
    if (!card) return;
    const text = (this.#openui(true) ? openuiCard : formatCard)(card, this.#sourceName(card.sourceChat), new Date(card.createdAt));
    const sent = await this.#sender.send({ chat: this.#ownerChat(), text });
    // Replying to the card (「2，需求」「平台 iOS，确认」) reaches `onThread` like a preview does.
    this.#store.linkThreadMessage(cardThread(card.id), sent, chatKey(this.#ownerChat()));
  }

  /**
   * A card for the owner's DM — one record, one PR — when OpenUI cards are on; false = not sent, and
   * the caller's text answer stands alone.
   */
  async showCard(card: CardSpec): Promise<boolean> {
    if (!this.#openui(true)) return false;
    await this.#sender.send({ chat: this.#ownerChat(), text: openuiMessage(card) });
    return true;
  }

  /** To the owner's DM; `card` is the same content as an OpenUI card, sent instead when they are on. */
  async #say(text: string, card?: CardSpec) {
    await this.#sender.send({ chat: this.#ownerChat(), text: card && this.#openui(true) ? openuiMessage(card) : text });
  }
}
