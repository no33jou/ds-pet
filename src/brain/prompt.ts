import { readFileSync } from "node:fs";
import type { ChatLine, Memory } from "../memory/store.ts";
import type { ChatMessage } from "./deepseek.ts";
import { reactionKeywords } from "../sunny/reactions.ts";

export function loadPersona(path: string, maxChars: number): string {
  return readFileSync(path, "utf8").slice(0, maxChars);
}

/**
 * One persona, its tone by scene: `## 语气：工作群` sections are kept only
 * for their own scene, everything else is shared. A persona without such sections is unchanged.
 */
export function personaFor(persona: string, tone: string): string {
  const [core, ...tones] = persona.split(/^(?=## 语气：)/m);
  const mine = tones.find((section) => section.slice("## 语气：".length).split("\n")[0]!.trim() === tone);
  return [core!.trim(), mine?.trim()].filter(Boolean).join("\n\n");
}

/** A skill file (`skills/<name>/SKILL.md`) as prompt text: the body, without its YAML frontmatter. */
export function loadSkill(path: string): string {
  return readFileSync(path, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim();
}

export type ChatScene = {
  /** "群「iOS 测试群」" or "和 小王 的私聊" */
  where: string;
  /** Sunny uid → display name, for rendering memories about people. */
  names: Map<string, string>;
};

const visibilityLabel: Record<Memory["visibility"], string> = {
  global: "你自己的经历",
  person: "对人的印象",
  group: "这个群里的事",
  private: "私聊里知道的事",
  owner: "owner 交代的工作",
};

const dayMs = 24 * 60 * 60 * 1000;

/** `3周前` for what has had time to go stale; empty for this day and for person traits. */
function ageOf(memory: Memory, now: number): string {
  if (memory.visibility === "global" || memory.visibility === "person") return "";
  const days = Math.floor((now - memory.createdAt) / dayMs);
  if (days < 1) return "";
  if (days < 7) return `${days}天前`;
  if (days < 30) return `${Math.floor(days / 7)}周前`;
  if (days < 365) return `${Math.floor(days / 30)}个月前`;
  return `${Math.floor(days / 365)}年前`;
}

/**
 * One memory per line, with its scope and — for group news, private notes and owner work — how
 * old it is, so 「上周定的」 is not read as 「现在定的」. A line already contained in an earlier one
 * is dropped: the extractor sometimes restates the same fact in a later window.
 */
function renderMemories(memories: Memory[], names: Map<string, string>, now: number): string {
  if (memories.length === 0) return "（暂无）";
  const rendered: string[] = [];
  const lines: string[] = [];
  for (const memory of memories) {
    const flat = memory.content.replace(/\s+/g, "");
    if (!flat || rendered.some((earlier) => earlier.includes(flat))) continue;
    rendered.push(flat);
    const who = memory.subjectId ? `${names.get(memory.subjectId) ?? memory.subjectId}：` : "";
    const age = ageOf(memory, now);
    lines.push(`- [${visibilityLabel[memory.visibility]}]${age ? `（${age}）` : ""} ${who}${memory.content}`);
  }
  return lines.join("\n");
}

/** What the conversation knows beyond its last 30 lines. All optional. */
export type ChatContext = {
  /** The chat's rolling topic summary. */
  summary?: string;
  /** What the message being answered replies to — present even when it scrolled out of the log. */
  quoted?: { name: string; text: string };
  /** Sunny id of the message being answered; its reply chain picks the topic. */
  focusId?: string;
  /** Names of the fish's own stickers; empty or absent means it has none to send. */
  stickers?: string[];
  /** 「你现在会的」 (brain/abilities.ts); it replaces the plain 飞书 note. */
  abilities?: string;
};

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/**
 * The topic a message belongs to, by reply chain alone (Sunny groups have no native topics):
 * climb to the oldest ancestor still in `lines`, then take everything that replies into that
 * tree. Returns message ids; always contains `focusId`. Deterministic, no model call.
 */
export function topicOf(lines: ChatLine[], focusId: string): Set<string> {
  const byId = new Map(lines.flatMap((line) => (line.messageId ? [[line.messageId, line] as const] : [])));
  let root = focusId;
  const climbed = new Set([root]);
  while (true) {
    const parent = byId.get(root)?.replyTo;
    if (!parent || !byId.has(parent) || climbed.has(parent)) break;
    climbed.add(parent);
    root = parent;
  }
  const children = new Map<string, string[]>();
  for (const line of lines) {
    if (line.messageId && line.replyTo) children.set(line.replyTo, [...(children.get(line.replyTo) ?? []), line.messageId]);
  }
  const topic = new Set([root, focusId]);
  const queue = [root];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (topic.has(child)) continue;
      topic.add(child);
      queue.push(child);
    }
  }
  return topic;
}

/** `2026/11/14 周六 15:04`: to the minute, so two turns in the same minute share a prompt prefix. */
function now(date = new Date()): string {
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${date.toLocaleDateString("zh-CN")} ${date.toLocaleDateString("zh-CN", { weekday: "short" })} ${time}`;
}

/**
 * System prompt = persona + abilities + how to answer, then what changes turn by turn (memories,
 * summary, where and when). Recent chat is replayed
 * as turns: the fish's own lines as `assistant`, everyone else's as `user` prefixed with their
 * name and, when it is a reply, who they answer. When the message being answered sits in a reply
 * chain, only that chain is replayed; the rest of the group becomes background in the system prompt.
 */
export function buildChatPrompt(
  persona: string,
  scene: ChatScene,
  memories: Memory[],
  recent: ChatLine[],
  context: ChatContext = {},
): ChatMessage[] {
  const topic = context.focusId ? topicOf(recent, context.focusId) : new Set<string>();
  const split = topic.size > 1;
  const inTopic = (line: ChatLine) => Boolean(line.messageId && topic.has(line.messageId));
  const inOrder = split ? recent.filter(inTopic) : recent;
  // The log is in message time, so an answer to an earlier message sorts after the one being
  // answered now; ending on the fish's own line leaves the model nothing to reply to.
  const focus = inOrder.find((line) => line.messageId !== undefined && line.messageId === context.focusId);
  const turns = focus ? [...inOrder.filter((line) => line !== focus), focus] : inOrder;
  const background = split ? recent.filter((line) => !inTopic(line)) : [];
  const byId = new Map(recent.flatMap((line) => (line.messageId ? [[line.messageId, line] as const] : [])));
  const speaker = (line: ChatLine) => (line.isSelf ? "你" : line.speakerName);
  const marker = (line: ChatLine) => {
    const parent = line.replyTo ? byId.get(line.replyTo) : undefined;
    return parent ? `（↩ 回复 ${speaker(parent)}『${clip(parent.text, 20)}』）` : "";
  };
  const marks = [
    ...(context.stickers?.length
      ? [`  - \`[[sticker:名字]]\`：发一张你自己的表情包，可以跟在话后面，也可以只发它不说话。名字只能从这几个里选：${context.stickers.join(" / ")}。偶尔用，别每条都发。`]
      : []),
    `  - \`[[reaction:关键词]]\`：表情回应，给对方那条消息点个表情。表个态比说话更合适时（被夸、收到好消息、别人只是随口分享）只输出这一行；也可以先说一句再跟这一行，两个都会发出去。关键词只能从这几个里选：${reactionKeywords.join(" / ")}。`,
  ];
  // Ordered by how often a block changes: what is the same on every turn of this chat comes first,
  // so the provider's prefix cache covers it; the clock is last.
  const system = [
    persona,
    // The board answers before chat does; reaching here means the wording was missed, not that Lark is down.
    context.abilities ??
      "## 飞书\n你是接着飞书多维表格的，但这里的聊天手上没有工具。主人想查任务、需求或 bug，别说「查不了」「连不上飞书」，让他直接说「我的任务」或报编号（SPB-0123）。",
    [
      "## 怎么回",
      "- 对话里最后一条是你现在要回的，更早的是上下文：别把已经答过的再答一遍，也别替别人回答。",
      "- 只输出你要发的那条消息本身，不要加引号或说话人前缀，不要解释你在做什么。",
      "- 下面的标记各占一行，写在消息最后，发出去时会被换成对应的动作，别人看不到标记本身：",
      ...marks,
    ].join("\n"),
    `## 你记得的\n${renderMemories(memories, scene.names, Date.now())}`,
    ...(context.summary ? [`## 之前聊过\n${context.summary}`] : []),
    ...(background.length > 0
      ? [`## 群里其他在聊的（只是背景，别接这些话）\n${background.map((line) => `- ${speaker(line)}：${clip(line.text, 100)}`).join("\n")}`]
      : []),
    ...(split ? ["## 你在回的这件事\n下面的对话是按回复链挑出来的同一件事，只针对它回答。"] : []),
    ...(context.quoted ? [`## 正在回复\n最后那条消息是在回复 ${context.quoted.name}：『${clip(context.quoted.text, 200)}』`] : []),
    `## 现在\n你在${scene.where}。现在是 ${now()}。`,
  ].join("\n\n");
  return [
    { role: "system", content: system },
    ...turns.map(
      (line): ChatMessage =>
        line.isSelf ? { role: "assistant", content: line.text } : { role: "user", content: `${line.speakerName}${marker(line)}：${line.text}` },
    ),
  ];
}

/** Proactive turn: the model may decline by answering exactly `[skip]`. */
export const proactiveInstruction =
  "（系统：没有人 @你。看看最近的聊天，如果有自然、有趣、不打扰的话可以说一句；否则只回答 [skip]。）";

/** Free chat (`/freeChat on`): every message gets a look, and one meant for the fish is answered in full. */
export const freeChatInstruction =
  "（系统：这条消息没有 @你，但这个群开了自由聊天。有人叫你、问你，或者你确实有自然的话想接，就正常回答，需要时可以联网查；否则只回答 [skip]。）";

export const skipToken = "[skip]";
