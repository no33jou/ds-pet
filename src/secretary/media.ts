import { mkdirSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fetchableUrl, type Attachment } from "../sunny/inbound.ts";

/** Download caps by kind: big enough for real screenshots, logs and screen recordings, small enough for a laptop. */
export const maxBytes: Record<Attachment["kind"], number> = { image: 10 << 20, file: 50 << 20, video: 100 << 20, sticker: 5 << 20 };
/** A text file larger than this is uploaded but not read. */
const maxReadBytes = 5 << 20;

export type Fetched = { bytes: Uint8Array; mime: string };
export type FetchFile = (url: string, limit: number) => Promise<Fetched>;

const maxRedirects = 3;

export const fetchFile: FetchFile = async (url, limit) => {
  const signal = AbortSignal.timeout(60_000);
  let response = await fetch(url, { signal, redirect: "manual" });
  // Followed by hand, so a public URL cannot bounce the download onto this Mac.
  for (let hop = 0; response.status >= 300 && response.status < 400 && hop < maxRedirects; hop++) {
    const next = new URL(response.headers.get("location") ?? "", url).href;
    if (!fetchableUrl(next)) throw new Error("redirect to a local address");
    url = next;
    response = await fetch(url, { signal, redirect: "manual" });
  }
  if (!response.ok) throw new Error(`fetch ${response.status}`);
  if (Number(response.headers.get("content-length") ?? 0) > limit) throw new Error("too large");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > limit) throw new Error("too large");
  return { bytes, mime: (response.headers.get("content-type") ?? "").split(";")[0]!.trim() };
};

const textExtensions = new Set([".log", ".txt", ".json", ".crash", ".ips", ".trace", ".out", ".err", ".md", ".csv", ".xml", ".yaml", ".yml"]);
const imageExtensions: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/heic": ".heic" };

/** A log or other plain text worth reading, judged by name, then type, then content. */
export function isText(name: string, mime: string, bytes: Uint8Array): boolean {
  if (bytes.length > maxReadBytes) return false;
  if (textExtensions.has(extname(name).toLowerCase()) || mime.startsWith("text/") || mime === "application/json") return true;
  // No name to go by: text has no NUL bytes in its first few KB.
  return !extname(name) && bytes.length > 0 && !bytes.subarray(0, 4096).includes(0);
}

/**
 * Where a downloaded file lives: a folder per message and position, the file under its own name —
 * lark-cli names the upload after the local file, so that is the name people see in 飞书.
 */
export function savePath(dir: string, messageId: string, index: number, attachment: Attachment, mime: string): string {
  const own = basename(attachment.name ?? "").replace(/[^\w.\-一-鿿]/g, "_").slice(-80);
  const fallback = `${{ image: "截图", video: "视频", file: "文件", sticker: "表情" }[attachment.kind]}${imageExtensions[mime] ?? (attachment.kind === "video" ? ".mp4" : "")}`;
  return join(dir, `${messageId.replace(/[^\w-]/g, "_")}-${index}`, own || fallback);
}

export function save(path: string, bytes: Uint8Array) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, bytes);
}

const errorLine = /error|exception|fatal|crash|fail|panic|abort|give up|timed? ?out|denied|refused|放弃|超时|assert|terminat|signal|SIGABRT|SIGSEGV|EXC_|Thread \d+ Crashed|traceback|caused by|堆栈|错误|失败|崩溃|异常|^\s*at |^[EF]\/|\bE\s|\bF\s/i;

/**
 * The part of a log a person would read: every line that looks like an error, with two lines
 * of context, in order. A log without such lines gives its tail, where the trouble usually is.
 */
export function logExcerpt(text: string, maxLines = 120, maxChars = 6000): { excerpt: string; lines: number } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (!errorLine.test(line)) return;
    for (let at = Math.max(0, index - 2); at <= Math.min(lines.length - 1, index + 2); at += 1) keep.add(at);
  });
  const picked = keep.size > 0 ? [...keep].sort((a, b) => a - b) : lines.map((_, index) => index).slice(-40);
  const out: string[] = [];
  let previous = -2;
  for (const index of picked.slice(0, maxLines)) {
    if (index > previous + 1 && out.length > 0) out.push("…");
    out.push(lines[index]!);
    previous = index;
  }
  return { excerpt: out.join("\n").slice(0, maxChars), lines: lines.length };
}

export function humanSize(bytes: number): string {
  if (bytes >= 1 << 20) return `${(bytes / (1 << 20)).toFixed(1)} MB`;
  if (bytes >= 1 << 10) return `${Math.round(bytes / (1 << 10))} KB`;
  return `${bytes} B`;
}
