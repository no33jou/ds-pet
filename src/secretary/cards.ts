import type { Platform, TableConfig, WorkKind } from "../config.ts";
import type { Candidate } from "../memory/store.ts";
import { clip } from "./report.ts";
import { platformNames } from "./requirements.ts";

export const kindLabel: Record<WorkKind, string> = { bug: "Bug", todo: "需求" };
export const otherKind = (kind: WorkKind): WorkKind => (kind === "bug" ? "todo" : "bug");

export type CardAction = "record" | "record-as-other" | "ignore" | "merge";

const actions: Record<string, CardAction> = { "1": "record", "2": "record-as-other", "3": "ignore", "4": "merge" };

export const candidateTime = (at: Date) => at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

/** The answers a DM card takes, by number. */
export function cardOptions(candidate: Candidate): string[] {
  return [
    `1 记为${kindLabel[candidate.kind]}`,
    `2 改记为${kindLabel[otherKind(candidate.kind)]}`,
    "3 忽略",
    ...(candidate.duplicateOf ? [`4 合并到 ${candidate.duplicateOf}`] : []),
  ];
}

export function formatCard(candidate: Candidate, where: string, at: Date): string {
  const platforms = candidate.platforms.length > 0 ? ` · ${candidate.platforms.join("/")}` : "";
  return [
    `#${candidate.id} 疑似${kindLabel[candidate.kind]} · [${where}] ${candidate.reporterName} ${candidateTime(at)}`,
    `「${clip(candidate.quote, 200)}」${candidate.attachments.length > 0 ? ` 📎${candidate.attachments.length} 个附件` : ""}`,
    /```/.test(candidate.detail) ? "🧾 附日志" : undefined,
    `${candidate.title} · ${candidate.priority}${platforms}`,
    candidate.duplicateOf ? `看起来和 ${candidate.duplicateOf} 是同一个问题` : undefined,
    candidate.related.length > 0 ? `其他端已经有：${candidate.related.join("、")}（不同端分开记）` : undefined,
    cardOptions(candidate).join("   "),
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** "1" acts on the latest pending card; "7 1" or "#7 1" on card 7. */
export function parseCardReply(text: string): { cardId?: number; action: CardAction } | undefined {
  const match = /^\s*(?:#?(\d+)\s+)?([1-4])\s*$/.exec(text);
  if (!match) return undefined;
  const action = actions[match[2]!];
  if (!action) return undefined;
  return { cardId: match[1] ? Number(match[1]) : undefined, action };
}

/** The user columns a preview shows (开发 / PM / 设计, or 指派人), 提交人 aside: it is filled from the reporter. */
export function shownUserFields(table: TableConfig): string[] {
  return [...new Set([table.assigneeField, ...(table.verifierFields ?? [])])].filter((field): field is string => Boolean(field) && field !== table.reporterField);
}

/** What a preview shows besides the card itself: table labels for its platforms, the ones the table lacks, and the user columns. */
export function previewFacts(card: Candidate, table: TableConfig) {
  return {
    labels: card.platforms.map((platform) => table.platforms[platform]).filter((label): label is string => Boolean(label)),
    dropped: card.platforms.filter((platform) => !table.platforms[platform]).map((platform) => platformNames[platform]),
    people: shownUserFields(table).map((field) => [field, (card.assignees[field] ?? []).map((user) => user.name).join("、")] as const),
  };
}

/** How the owner answers a preview; the last lines of both the text and the OpenUI form. */
export function previewInstructions(card: Candidate, table: TableConfig): string[] {
  return [
    "回复这条：「确认」写进飞书 ·「取消」作废",
    `要改就回：「P0」「平台 iOS 安卓」「${shownUserFields(table)[0] ?? "指派人"} 名字」「标题 …」「改成${kindLabel[otherKind(card.kind)]}」`,
  ];
}

/**
 * The second look before a capture is written: every field it will fill, the
 * empty ones marked, and how to change them. Posted as a reply; the owner answers that reply.
 */
export function formatPreview(card: Candidate, table: TableConfig, notes: string[] = []): string {
  const { labels, dropped, people } = previewFacts(card, table);
  return [
    `📝 #${card.id} 待确认 · ${kindLabel[card.kind]}`,
    `标题：${card.title}`,
    `等级：${card.priority}`,
    `${table.platformField}：${labels.join("、") || "（未指定）"}`,
    ...people.map(([field, names]) => `${field}：${names || "（未指定）"}`),
    ...(table.reporterField ? [`${table.reporterField}：${card.reporterName}`] : []),
    card.detail ? `描述：${clip(card.detail.replace(/\s+/g, " "), 150)}` : undefined,
    card.attachments.length > 0 ? `📎 ${card.attachments.length} 个附件，确认后一起传` : undefined,
    card.duplicateOf ? `⚠️ 看起来和 ${card.duplicateOf} 是同一个，回「合并」追加到它下面` : undefined,
    card.related.length > 0 ? `其他端已经有：${card.related.join("、")}（不同端分开记，会写进描述）` : undefined,
    dropped.length > 0 ? `${kindLabel[card.kind]}表没有这个端：${dropped.join("、")}` : undefined,
    ...notes,
    ...previewInstructions(card, table),
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

export type ConfirmReply =
  | { action: "record" | "ignore" | "merge" }
  | { action: "edit"; kind?: WorkKind; priority?: string; platforms?: Platform[]; title?: string; assignments: string; confirm?: boolean };

/**
 * The owner's one-word answer to a preview or a DM card — the fast path that needs no model:
 * 「确认」「取消」「合并」 or a card option number (「2」, or 「2，需求」 which only repeats it; option 2
 * flips `current`). Anything longer (「平台 iOS，开发 alex」) is the chat model's to read
 * (secretary/actions.ts). Undefined = not a one-word answer.
 */
export function parseConfirmReply(text: string, current?: WorkKind): ConfirmReply | undefined {
  const said = text.replace(/^(@\S+\s*)+/, "").trim();
  if (/^(确认|提交|ok|好的?|可以|没问题|对的?|是的?|1)[!！。~～]*$/i.test(said)) return { action: "record" };
  if (/^(取消|算了|不记了|作废|不要了|3)[!！。~～]*$/.test(said)) return { action: "ignore" };
  if (/^(合并|4)$/.test(said)) return { action: "merge" };
  if (current && /^2(?:[\s,，、。.:：]*(改成?|记为|记成)?\s*(需求|bug))?[!！。~～]*$/i.test(said)) {
    return { action: "edit", kind: otherKind(current), assignments: "", confirm: true };
  }
  return undefined;
}
