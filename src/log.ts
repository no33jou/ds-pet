import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

type Level = "debug" | "info" | "warn" | "error";

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = order[(process.env.DS_PET_LOG as Level | undefined) ?? "info"] ?? order.info;

function emit(level: Level, scope: string, message: string, fields?: Record<string, unknown>) {
  if (order[level] < threshold) return;
  const extra = fields
    ? " " +
      Object.entries(fields)
        .map(([key, value]) => `${key}=${typeof value === "bigint" ? value.toString() : JSON.stringify(value)}`)
        .join(" ")
    : "";
  logLine(`${new Date().toISOString()} ${level.toUpperCase()} [${scope}] ${message}${extra}`, level === "error" || level === "warn");
}

/** Where lines go once `logToFiles` ran; until then (tests, CLIs) the console. */
let sink: ((line: string) => void) | undefined;

/** One already-formatted line (the pet's own, or the IM server's stderr). A terminal still sees it; a failed write falls back to the console. */
export function logLine(line: string, toStderr = false) {
  if (sink) {
    try {
      sink(line);
      if (!process.stdout.isTTY) return;
    } catch {
      // Disk full or the folder gone: the console (nohup / launchd's file) still has it.
    }
  }
  (toStderr ? console.error : console.log)(line);
}

/** Local date, so a day's file starts at the owner's midnight. */
const localDay = (at: Date) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
const dailyFile = /^ds-pet-(\d{4}-\d{2}-\d{2})\.log$/;

/**
 * The running pet's log: `<dir>/ds-pet-YYYY-MM-DD.log`, one file a day; at each new day, files older
 * than `keepDays` are deleted. Synchronous appends: a crash loses no line, and the pet logs a few lines a message.
 */
export function logToFiles(dir: string, keepDays = 14, now = () => new Date()) {
  mkdirSync(dir, { recursive: true });
  let day = "";
  sink = (line) => {
    const today = localDay(now());
    if (today !== day) {
      day = today;
      const cutoff = localDay(new Date(now().getTime() - keepDays * 86_400_000));
      for (const name of readdirSync(dir)) {
        const date = dailyFile.exec(name)?.[1];
        if (date && date < cutoff) unlinkSync(join(dir, name));
      }
    }
    appendFileSync(join(dir, `ds-pet-${day}.log`), `${line}\n`);
  };
}

export function logger(scope: string) {
  return {
    debug: (message: string, fields?: Record<string, unknown>) => emit("debug", scope, message, fields),
    info: (message: string, fields?: Record<string, unknown>) => emit("info", scope, message, fields),
    warn: (message: string, fields?: Record<string, unknown>) => emit("warn", scope, message, fields),
    error: (message: string, fields?: Record<string, unknown>) => emit("error", scope, message, fields),
  };
}

export type Logger = ReturnType<typeof logger>;
