import type { Platform, WorkKind } from "../config.ts";
import type { RecordRef } from "./bitable.ts";
import { byStatus } from "./tasks.ts";

/**
 * 「SPT-12 开始做了」 → 状态. Targets are real options of the two tables (read with
 * `+field-get 状态`, 2026-11-07): a filter or write naming a missing option fails the whole
 * request, so these are never guessed. First match wins; 打回 is checked before 通过.
 */
export const transitions: Record<WorkKind, [RegExp, string][]> = {
  todo: [
    [/打回|验收不通过|不通过/, "开发中"],
    [/验收通过|验收完|上线了|(?<!设计)已完成/, "已完成"],
    [/做完|开发完|写完|提测|可以验收|待验收/, "验收中"],
    [/开始(做|开发|写)|开工|在做|动手了/, "开发中"],
  ],
  bug: [
    [/打回|验收不通过|不通过|没修好|还有问题|复现了/, "验收不通过❌"],
    [/验收通过|确认修好|没问题了/, "验收通过"],
    [/修好|修完|已修复|提测|可以验收|待验收/, "待验收"],
    [/开始(修|看|处理)|在修|在看|跟进了/, "修复中"],
  ],
};

/** The states a record of this kind can be moved to. */
export const advanceStates = (kind: WorkKind): string[] => [...new Set(transitions[kind].map(([, state]) => state))];

/** 「修好了吗？」 asks about the status; only statements move it. */
const question = /[吗嘛么？?]\s*$|了没|没有?\s*$|是不是|有没有|能不能/;

/** Past this, it is a discussion that happens to use a verb (「复现了，看起来是缓存问题」), not a status call. */
const maxCommandChars = 10;

export function parseAdvance(text: string, kind: WorkKind): string | undefined {
  const said = text.replace(/@\S+|\b(?:SPB|SPT)-?\d{1,5}\b/gi, "").replace(/\s+/g, "").trim();
  if (said.length > maxCommandChars || question.test(text.trim())) return undefined;
  return transitions[kind].find(([pattern]) => pattern.test(text))?.[1];
}

/** 「指派人 Dana，开发 bob」 in a capture: who goes into which user field. Role words only; names end at punctuation or space. */
export function parseAssignments(text: string): { role: string; name: string }[] {
  return [...text.matchAll(/(指派人|指派给|负责人|开发|PM|产品|设计)\s*[:：为是给]?\s*([^\s，,。;；、:：]+)/g)].map((match) => ({ role: match[1]!, name: match[2]! }));
}

const platformWords: [RegExp, Platform[]][] = [
  [/全平台|全端|所有端/, ["ios", "android", "mac", "web"]],
  [/双端/, ["ios", "android"]],
  [/\biOS\b|苹果手机|iPhone|iPad/i, ["ios"]],
  [/\bAndroid\b|安卓/i, ["android"]],
  [/\bmac(?:OS)?\b|苹果电脑/i, ["mac"]],
  [/\bweb\b|网页|\bH5\b/i, ["web"]],
  [/后端|服务端|\bbackend\b/i, ["backend"]],
];

/** 「记录，iOS Mac」「双端」: the platforms the owner named in the capture, in a fixed order; empty = let the model judge. */
export function parsePlatforms(text: string): Platform[] {
  const named = new Set(platformWords.flatMap(([pattern, platforms]) => (pattern.test(text) ? platforms : [])));
  return (["ios", "android", "mac", "web", "backend"] as const).filter((platform) => named.has(platform));
}

/** Platforms that share one record: iOS and Mac are one codebase and one team. Every other platform gets a record of its own. */
const sharedTickets: Platform[][] = [["ios", "mac"]];

const ticketKey = (platform: Platform): Platform => sharedTickets.find((group) => group.includes(platform))?.[0] ?? platform;

/**
 * One record per group: 「iOS Android Mac」 → [[ios, mac], [android]]. A report that names no
 * platform is still one record.
 */
export function ticketGroups(platforms: Platform[]): Platform[][] {
  const groups = new Map<Platform, Platform[]>();
  for (const platform of platforms) groups.set(ticketKey(platform), [...(groups.get(ticketKey(platform)) ?? []), platform]);
  return groups.size > 0 ? [...groups.values()] : [[]];
}

/** Could these two be the same record? Unknown platforms might be; Android and iOS never are. */
export function sharesTicket(a: Platform[], b: Platform[]): boolean {
  return a.length === 0 || b.length === 0 || a.some((left) => b.some((right) => ticketKey(left) === ticketKey(right)));
}

export const platformLabel = (platforms: Platform[]) => platforms.map((platform) => platformNames[platform]).join("/") || "未指定端";

export type SplitTask = { title: string; platform: Platform | null };

export const splitInstruction = `你是研发团队的项目经理。把这条需求拆成可以分给不同人做的子任务，通常一端一条（iOS / Android / Mac / Web / 后端 / 设计），没有必要就不拆那么细。
返回 JSON：{"tasks": [{"title": "不超过 30 字，以动词开头", "platform": "ios"|"android"|"mac"|"web"|"backend"|null}]}
最多 6 条。设计类任务 platform 为 null。`;

export const platformNames: Record<Platform, string> = { ios: "iOS", android: "Android", mac: "Mac", web: "Web", backend: "后端" };

export function renderSplit(parent: string, title: string, tasks: SplitTask[]): string {
  const lines = tasks.map((task, index) => `${index + 1}. [${task.platform ? platformNames[task.platform] : "通用"}] ${task.title}`);
  return [`${parent} ${title} 拆成 ${tasks.length} 条子需求（父记录挂 ${parent}）：`, ...lines, "回「拆分通过」建记录，「拆分取消」作废。"].join("\n");
}

/** 看板: both tables, grouped by status, a few lines each with who is on it. */
export function renderBoard(boards: { label: string; records: RecordRef[]; assigneeField?: string }[], perStatus = 5): string {
  const sections = boards.map(({ label, records, assigneeField }) => {
    if (records.length === 0) return `【${label}】没有进行中的`;
    const groups = byStatus(records).map(([status, items]) => {
      const lines = items.slice(0, perStatus).map((record) => {
        const who = assigneeField ? (record.people[assigneeField] ?? []).map((user) => user.name).filter(Boolean).join("、") : "";
        return `  - ${record.publicId} ${record.title.split("\n")[0]}${who ? `（${who}）` : ""}`;
      });
      const more = items.length > perStatus ? [`  … 还有 ${items.length - perStatus} 条`] : [];
      return [`${status} ${items.length}`, ...lines, ...more].join("\n");
    });
    return [`【${label}】${records.length} 条`, ...groups].join("\n");
  });
  return sections.join("\n\n");
}
