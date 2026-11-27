import type { TableConfig, WorkKind } from "../config.ts";
import type { Candidate } from "../memory/store.ts";
import type { RecordRef } from "./bitable.ts";
import { candidateTime, kindLabel, previewFacts, previewInstructions, cardOptions } from "./cards.ts";
import { clip } from "./report.ts";
import { byStatus, type MyTasks } from "./tasks.ts";

/**
 * The owner DM's messages drawn as an ```openui fence (OpenUI Lang, rendered by the Sunny client's
 * OpenUI renderer — team-docs docs/protocols/OpenUI-Markdown.md): candidate cards, previews, and
 * what is read from the Lark tables (my tasks, one record) and GitHub (one PR). Behind `secretary.openuiCards`:
 * a client without the tweak shows the source. Buttons would do nothing (`@ToAssistant` is ignored
 * outside AI chats), so an answer the owner has to give stays text, written under the fence.
 *
 * Every card is one template, `CardSpec`; components are the chat library of
 * @openuidev/browser-bundle@0.2.1 (no Stack / colored Tag there — TagBlock takes plain strings).
 */

type Variant = "info" | "warning" | "error" | "success";

export type CardSpec = {
  title: string;
  subtitle?: string;
  tags?: string[];
  lines?: (string | undefined)[];
  /** A heading over a compact list; `more` = rows left out. */
  sections?: { heading: string; description?: string; items: { title: string; subtitle?: string }[]; more?: number }[];
  callouts?: (readonly [Variant, string, string] | undefined)[];
  /** Label → value rows (指派人 → Alex). */
  fields?: (readonly [string, string])[];
  /** A process in order: title → where it stands. */
  steps?: (readonly [string, string])[];
  /** One button opening an http(s) page; the only action a non-AI chat carries out. */
  link?: readonly [string, string];
};

/**
 * OpenUI Lang string literal: JSON escaping, which its parser accepts, with backticks as ` so a
 * quoted 「```」 can never read as the end of the fence.
 */
const str = (text: string) => JSON.stringify(text).replace(/`/g, "\\u0060");

/** Structure first, then each piece: the renderer draws in arrival order. */
export function program(spec: CardSpec): string {
  const top: [string, string][] = [["header", `CardHeader(${str(spec.title)}, ${str(spec.subtitle ?? "")})`]];
  const nested: [string, string][] = [];
  if (spec.tags?.length) top.push(["tags", `TagBlock([${spec.tags.map(str).join(", ")}], "sm")`]);
  if (spec.fields?.length) {
    const rows = spec.fields.map(([left, right]) => `{left: ${str(left)}, right: ${str(right)}, rightVariant: "text"}`);
    top.push(["fields", `EntityList([${rows.join(", ")}], "small")`]);
  }
  spec.lines?.filter((line): line is string => Boolean(line)).forEach((line, i) => top.push([`line${i}`, `TextContent(${str(line)})`]));
  spec.sections?.forEach((section, s) => {
    top.push([`head${s}`, `InlineHeader(${str(section.heading)}${section.description ? `, ${str(section.description)}` : ""})`]);
    const items = section.items.map((item, i) => {
      const name = `item${s}_${i}`;
      nested.push([name, `ListItem(${str(item.title)}${item.subtitle ? `, ${str(item.subtitle)}` : ""})`]);
      return name;
    });
    if (items.length > 0) top.push([`list${s}`, `ListBlock([${items.join(", ")}], null, "small")`]);
    if (section.more) top.push([`more${s}`, `TextContent(${str(`… 还有 ${section.more} 条`)}, "small")`]);
  });
  if (spec.steps?.length) {
    const steps = spec.steps.map(([title, details], i) => {
      nested.push([`step${i}`, `StepsItem(${str(title)}, ${str(details)})`]);
      return `step${i}`;
    });
    top.push(["steps", `Steps([${steps.join(", ")}])`]);
  }
  spec.callouts
    ?.filter((callout) => callout !== undefined)
    .forEach(([variant, title, body], i) => top.push([`note${i}`, `Callout(${str(variant)}, ${str(title)}, ${str(body)})`]));
  if (spec.link) top.push(["link", `Buttons([Button(${str(spec.link[0])}, @OpenUrl(${str(spec.link[1])}), "secondary")])`]);
  return [`root = Card([${top.map(([name]) => name).join(", ")}])`, ...[...top, ...nested].map(([name, value]) => `${name} = ${value}`)].join("\n");
}

/** The message: the card, then any plain-text lines (what the owner answers with). */
export const openuiMessage = (spec: CardSpec, after: string[] = []) => ["```openui", program(spec), "```", ...after].join("\n");

export function openuiPreview(card: Candidate, table: TableConfig, notes: string[] = []): string {
  const facts = previewFacts(card, table);
  return openuiMessage(
    {
      title: `📝 #${card.id} 待确认 · ${kindLabel[card.kind]}`,
      subtitle: card.title,
      tags: [card.priority, ...facts.labels],
      lines: [
        ...facts.people.map(([field, names]) => `${field}：${names || "（未指定）"}`),
        ...(table.reporterField ? [`${table.reporterField}：${card.reporterName}`] : []),
        card.detail ? `描述：${clip(card.detail.replace(/\s+/g, " "), 150)}` : undefined,
        card.attachments.length > 0 ? `📎 ${card.attachments.length} 个附件，确认后一起传` : undefined,
        ...notes,
      ],
      callouts: [
        card.duplicateOf ? ["warning", `可能和 ${card.duplicateOf} 重复`, "回「合并」追加到它下面"] : undefined,
        card.related.length > 0 ? ["info", "其他端已经有", `${card.related.join("、")}（不同端分开记，会写进描述）`] : undefined,
        facts.dropped.length > 0 ? ["warning", `${kindLabel[card.kind]}表没有这个端`, facts.dropped.join("、")] : undefined,
      ],
    },
    previewInstructions(card, table),
  );
}

export function openuiCard(candidate: Candidate, where: string, at: Date): string {
  return openuiMessage(
    {
      title: `#${candidate.id} 疑似${kindLabel[candidate.kind]}`,
      subtitle: `[${where}] ${candidate.reporterName} ${candidateTime(at)}`,
      tags: [candidate.priority, ...candidate.platforms],
      lines: [
        candidate.title,
        `「${clip(candidate.quote, 200)}」`,
        candidate.attachments.length > 0 ? `📎 ${candidate.attachments.length} 个附件` : undefined,
        /```/.test(candidate.detail) ? "🧾 附日志" : undefined,
      ],
      callouts: [
        candidate.duplicateOf ? ["warning", `可能和 ${candidate.duplicateOf} 重复`, "选 4 合并到它下面"] : undefined,
        candidate.related.length > 0 ? ["info", "其他端已经有", `${candidate.related.join("、")}（不同端分开记）`] : undefined,
      ],
    },
    [cardOptions(candidate).join("   ")],
  );
}

// MARK: Lark tables

const firstLine = (record: RecordRef) => clip(record.title.split("\n")[0]!, 60);

/** 我的任务 (renderTasks' card): a list per table × status. */
export function tasksSpec(tasks: MyTasks): CardSpec {
  const kinds = [["需求", tasks.todo], ["Bug", tasks.bug]] as const;
  const open = kinds.filter(([, records]) => records.length > 0);
  return {
    title: "🙋 我的任务",
    subtitle: open.length > 0 ? open.map(([label, records]) => `${label} ${records.length} 条`).join(" · ") : "手上没有未完成的任务",
    sections: open.flatMap(([label, records]) =>
      byStatus(records).map(([status, group]) => ({
        heading: `${label} · ${status}`,
        description: `${group.length} 条`,
        items: group.map((record) => ({ title: `${record.publicId} ${firstLine(record)}`, subtitle: record.priority || undefined })),
      })),
    ),
    callouts: [tasks.waiting > 0 ? ["info", `${tasks.waiting} 条需求在等验收`, "球在别人那边"] : undefined],
  };
}

/** One record of the Lark tables (lark_query by id): status and priority up top, then who and what. */
export function recordSpec(record: RecordRef, kind: WorkKind, table: TableConfig): CardSpec {
  const [title, ...body] = record.title.split("\n");
  const detail = [table.detailField ? record.detail : "", body.join("\n")].join("\n").trim();
  return {
    title: `${record.publicId} · ${kindLabel[kind]}`,
    subtitle: clip(title!, 80),
    tags: [record.status || "未填状态", record.priority || "未填优先级", ...record.platforms.map((platform) => table.platforms[platform] ?? platform)],
    fields: Object.entries(record.people)
      .filter(([, users]) => users.length > 0)
      .map(([field, users]) => [field, users.map((user) => user.name).join("、")] as const),
    lines: [detail ? clip(detail.replace(/\s+/g, " "), 300) : undefined],
    callouts: [(table.reviewStates ?? []).includes(record.status) ? ["info", "等验收", "做完了，等提交人 / PM 验收"] : undefined],
  };
}

// MARK: GitHub

export type PrCheck = { name?: string; context?: string; conclusion?: string; status?: string; state?: string };

export type PrCard = {
  repo: string;
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  author?: { login?: string };
  createdAt: string;
  mergedAt: string | null;
  baseRefName: string;
  headRefName: string;
  reviewDecision: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  statusCheckRollup?: PrCheck[];
};

/** One check's outcome in a word; CheckRun has status/conclusion, the older StatusContext has state. */
export function checkOutcome(check: PrCheck): "pass" | "fail" | "pending" {
  const value = (check.conclusion || check.state || check.status || "").toUpperCase();
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(value)) return "pass";
  if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(value)) return "fail";
  return "pending";
}

/** `2026-11-16 11:00`, local time: GitHub's timestamps are UTC. */
const minute = (iso: string) => {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};
const reviewWords: Record<string, string> = { APPROVED: "✅ 已通过", CHANGES_REQUESTED: "✋ 要求修改", REVIEW_REQUIRED: "⏳ 等 review" };

/** 「📟 @alex-gh Resume …」 → 「Resume …」: the shared account's prefix, shown as the person instead. */
const titlePrefix = /^\S*\s*@([A-Za-z0-9-]+)\s+/;
const bareTitle = (title: string) => title.replace(titlePrefix, "");
/** 「alex-gh（shared-bot 代提）」 when a shared account opened it for someone, else the author. */
const byWhom = (title: string, author = "?") => {
  const named = titlePrefix.exec(title)?.[1];
  return named && named.toLowerCase() !== author.toLowerCase() ? `${named}（${author} 代提）` : author;
};

/** A PR's way to merge, as steps: 创建 → Review → CI → 合并, each saying where it stands. */
export function prSpec(pr: PrCard): CardSpec {
  const checks = pr.statusCheckRollup ?? [];
  const failed = checks.filter((check) => checkOutcome(check) === "fail").map((check) => check.name || check.context || "?");
  const pending = checks.filter((check) => checkOutcome(check) === "pending").length;
  const passed = checks.length - failed.length - pending;
  const state = pr.mergedAt ? "已合并" : pr.state === "CLOSED" ? "已关闭" : pr.isDraft ? "草稿" : "打开";
  const review = reviewWords[pr.reviewDecision] ?? "无需 review";
  const ci = checks.length === 0 ? "没有 CI" : failed.length > 0 ? `❌ ${failed.length} 项失败` : pending > 0 ? `⏳ ${pending} 项进行中` : `✅ ${passed} 项全部通过`;
  return {
    title: `#${pr.number} ${clip(bareTitle(pr.title), 80)}`,
    subtitle: `${pr.repo} · ${byWhom(pr.title, pr.author?.login)} · ${pr.headRefName} → ${pr.baseRefName}`,
    tags: [state, `${pr.changedFiles} 个文件`, `+${pr.additions} / -${pr.deletions}`],
    steps: [
      ["创建", `${minute(pr.createdAt)}${pr.isDraft ? " · 还是草稿" : ""}`],
      ["Review", review],
      ["CI", passed < checks.length ? `${ci}（${passed}/${checks.length} 通过）` : ci],
      ["合并", pr.mergedAt ? `✅ ${minute(pr.mergedAt)} 合进 ${pr.baseRefName}` : pr.state === "CLOSED" ? "未合并就关了" : "还没合并"],
    ],
    callouts: [failed.length > 0 ? ["error", "CI 失败", failed.slice(0, 5).join("、") + (failed.length > 5 ? " …" : "")] : undefined],
    link: ["在 GitHub 打开", pr.url],
  };
}

export type PrListRow = { number: number; title: string; url: string; state: string; isDraft: boolean; author?: { login?: string }; updatedAt: string };

/** A github_query search: one section per repo that had hits; a lone hit gets its button. */
export function prListSpec(search: string, repos: { repo: string; rows: PrListRow[] }[]): CardSpec {
  const hit = repos.filter((entry) => entry.rows.length > 0);
  const all = hit.flatMap((entry) => entry.rows);
  const stateOf = (pr: PrListRow) => (pr.isDraft ? "草稿" : ({ OPEN: "打开", MERGED: "已合并", CLOSED: "已关闭" } as Record<string, string>)[pr.state] ?? pr.state);
  return {
    title: "🔀 PR 搜索",
    subtitle: `「${clip(search, 60)}」· ${all.length > 0 ? `${all.length} 个` : "没有结果"}`,
    sections: hit.map((entry) => ({
      heading: entry.repo,
      description: `${entry.rows.length} 个`,
      items: entry.rows.map((pr) => ({ title: `#${pr.number} ${clip(pr.title, 80)}`, subtitle: `${stateOf(pr)} · ${pr.author?.login ?? "?"} · 更新 ${minute(pr.updatedAt)}` })),
    })),
    ...(all.length === 1 ? { link: ["在 GitHub 打开", all[0]!.url] as [string, string] } : {}),
  };
}

export type PersonPr = PrListRow & { repo: string; reviewDecision?: string; statusCheckRollup?: PrCheck[] | null };


/** Where one PR of a person's stands, in one line: state · review · CI · updated. */
function prProgress(pr: PersonPr): string {
  const checks = pr.statusCheckRollup ?? [];
  const failed = checks.filter((check) => checkOutcome(check) === "fail").length;
  const pending = checks.filter((check) => checkOutcome(check) === "pending").length;
  const state = pr.isDraft ? "草稿" : ({ OPEN: "打开", MERGED: "已合并", CLOSED: "已关闭" } as Record<string, string>)[pr.state] ?? pr.state;
  const open = pr.state === "OPEN";
  return [
    state,
    open ? `Review ${reviewWords[pr.reviewDecision ?? ""] ?? "无需"}` : undefined,
    open && checks.length > 0 ? (failed > 0 ? `CI ❌ ${failed} 项失败` : pending > 0 ? `CI ⏳ ${pending} 项进行中` : "CI ✅") : undefined,
    `更新 ${minute(pr.updatedAt)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 「我的 PR」 / 「Bob 的 PR」: every repo's PRs that name or are by the person, newest first, failing CI called out. */
export function personPrSpec(who: string, state: string, prs: PersonPr[]): CardSpec {
  const repos = [...new Set(prs.map((pr) => pr.repo))];
  const failing = prs.filter((pr) => pr.state === "OPEN" && (pr.statusCheckRollup ?? []).some((check) => checkOutcome(check) === "fail"));
  const stateWord = ({ open: "打开的", merged: "已合并的", closed: "已关闭的", all: "" } as Record<string, string>)[state] ?? "";
  return {
    title: `🔀 ${who} PR`,
    subtitle: prs.length > 0 ? `${stateWord}共 ${prs.length} 个` : `没有${stateWord}PR`,
    sections: repos.map((repo) => {
      const rows = prs.filter((pr) => pr.repo === repo);
      return { heading: repo, description: `${rows.length} 个`, items: rows.map((pr) => ({ title: `#${pr.number} ${clip(bareTitle(pr.title), 80)}`, subtitle: prProgress(pr) })) };
    }),
    callouts: [failing.length > 0 ? ["error", "CI 失败", failing.map((pr) => `#${pr.number}`).join("、")] : undefined],
    ...(prs.length === 1 ? { link: ["在 GitHub 打开", prs[0]!.url] as [string, string] } : {}),
  };
}
