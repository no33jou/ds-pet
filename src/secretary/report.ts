import type { WorkKind } from "../config.ts";

/** What extraction may return beyond the title; every part optional, only what the report said. */
export type ReportParts = {
  detail?: string;
  steps?: string[];
  expected?: string;
  environment?: string;
  log?: string;
};

const maxLogLines = 15;
const maxLogChars = 1500;
/** The raw quote is provenance, not the report: a pasted log is already kept in 日志. */
export const maxQuoteChars = 500;

/**
 * Log lines the model picked, kept only if the report really contains them: a log is evidence,
 * and a paraphrased or invented stack trace is worse than none.
 */
export function verbatimLog(log: string | undefined, source: string): string {
  const sourceLines = source.split("\n");
  const kept: string[] = [];
  for (const picked of (log ?? "").split("\n").map((line) => line.trim()).filter(Boolean)) {
    // The model tends to drop timestamps and prefixes; put back the whole original line.
    const whole = sourceLines.find((line) => line.includes(picked))?.trimEnd();
    if (whole && !kept.includes(whole)) kept.push(whole);
  }
  return kept.slice(0, maxLogLines).join("\n").slice(0, maxLogChars);
}

/**
 * The record body under the title (skills/sunny-base). A bug reads as 现象 /
 * 复现 / 期望 / 环境 / 截图 / 日志 / 附件, each only when present; a requirement keeps its own prose
 * and gains what its reference picture shows and which files came with it.
 */
export function composeDetail(kind: WorkKind, parts: ReportParts, source: string, screenshot?: string, files?: string): string {
  const shot = screenshotNotes(screenshot);
  const attached = files?.trim() ? `附件：${files.trim()}` : "";
  if (kind === "todo") return [parts.detail?.trim(), shot && `参考图：\n${shot}`, attached].filter(Boolean).join("\n\n");
  const steps = (parts.steps ?? []).map((step) => step.trim()).filter(Boolean);
  const log = verbatimLog(parts.log, source);
  return [
    parts.detail?.trim() && `现象：${parts.detail.trim()}`,
    steps.length > 0 && `复现：\n${steps.map((step, index) => `（${index + 1}）${step}`).join("\n")}`,
    parts.expected?.trim() && `期望：${parts.expected.trim()}`,
    parts.environment?.trim() && `环境：${parts.environment.trim()}`,
    shot && `截图：\n${shot}`,
    log && `日志：\n\`\`\`\n${log}\n\`\`\``,
    attached,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What vision read, minus its 「判断」 paragraph (a note for classifying, not part of the report). */
function screenshotNotes(description: string | undefined): string {
  // Vision sometimes answers in markdown (`**判断**：`); the record is plain text.
  const plain = (description ?? "").replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/^#+\s*/gm, "");
  const paragraphs: string[] = [];
  for (const line of plain.split("\n").map((text) => text.trim()).filter(Boolean)) {
    if (/^(原文|画面|判断)\s*[：:]/.test(line) || paragraphs.length === 0) paragraphs.push(line);
    // A heading on its own line (`原文：`) continues on the next; list items keep their own lines.
    else paragraphs[paragraphs.length - 1] += line.startsWith("-") ? `\n${line}` : line;
  }
  return paragraphs.filter((paragraph) => !/^判断\s*[：:]/.test(paragraph)).join("\n");
}

export function clip(text: string, max = maxQuoteChars): string {
  return text.length > max ? `${text.slice(0, max)}…（共 ${text.length} 字）` : text;
}

/**
 * Logs from files, added when the record is written (the files are only downloaded then): each
 * gets its own block before 附件, and files that could not be fetched are said so.
 */
export function withFileLogs(detail: string, logs: { name: string; excerpt: string }[], failed: string[]): string {
  const blocks = [
    ...logs.filter((file) => file.excerpt.trim()).map((file) => `日志（${file.name}）：\n\`\`\`\n${file.excerpt}\n\`\`\``),
    ...(failed.length > 0 ? [`没能下载：${failed.join("、")}`] : []),
  ];
  if (blocks.length === 0) return detail;
  const at = detail.lastIndexOf("附件：");
  const head = at >= 0 ? detail.slice(0, at).trimEnd() : detail.trimEnd();
  const tail = at >= 0 ? detail.slice(at) : "";
  return [head, ...blocks, tail].filter(Boolean).join("\n\n");
}
