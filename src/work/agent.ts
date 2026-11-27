import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { logger } from "../log.ts";

const log = logger("work");

/** `read` cannot change files (each CLI's own switch); `write` can. */
export type Mode = "read" | "write";

/**
 * One coding-agent backend (claude / a second claude account / ccds / agy / codex / whatever
 * comes next), described as data so a new one is a config entry instead of a code change
 *.
 *
 * Templates: every `{{prompt}}` is the task, `{{session}}` the conversation to continue, and an
 * argument that is exactly `{{tier}}` is replaced by that tier's arguments (model, effort…).
 */
export type AgentSpec = {
  name: string;
  cmd: string;
  /** Legacy name for `read`. */
  args?: string[];
  read?: string[];
  write?: string[];
  /** Appended to the template to continue `{{session}}`. CLIs without one start over. */
  resume?: string[];
  /** Legacy: a whole template for continuing a session, used instead of `read` + `resume`. */
  resumeArgs?: string[];
  /** Tier name → the arguments that select it, e.g. `{ "scout": ["--model", "sonnet"] }`. */
  tiers?: Record<string, string[]>;
  /** Who makes the model. A review goes to a different vendor than the one that wrote the code. */
  vendor?: string;
  /** Whose quota it spends. Concurrency and rate-limit cooldowns are per pool. Defaults to `name`. */
  pool?: string;
  /** How many runs this pool takes at once. */
  cap?: number;
  /** Extra environment, `~` expanded: a second account is `CLAUDE_CONFIG_DIR`. */
  env?: Record<string, string>;
  billing?: "metered" | "subscription";
  /** Extra regex (case-insensitive) that marks this CLI's "out of quota" output. */
  quotaPattern?: string;
  timeoutSec?: number;
};

/** A config entry: a whole spec, or `extends` another one and overrides a few fields. */
export type AgentConfig = Partial<AgentSpec> & { name: string; extends?: string };

/** `session` is the CLI's own conversation id, when its output names one. */
export type AgentRun = { ok: boolean; output: string; seconds: number; command: string; session?: string; cost?: number };

export type RunOptions = { env?: Record<string, string>; signal?: AbortSignal };

export type RunCmd = (
  command: string,
  args: string[],
  timeoutMs: number,
  cwd: string,
  options?: RunOptions,
) => Promise<{ stdout: string; stderr: string }>;

const expandHome = (path: string) => path.replace(/^~(?=$|\/)/, homedir());

export const execRun: RunCmd = (command, args, timeoutMs, cwd, extra = {}) =>
  new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(extra.env ?? {}).map(([key, value]) => [key, expandHome(value)]));
    const options = {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      cwd,
      // `cwd` moves the process but leaves PWD pointing at the parent; the node-based CLIs
      // report and scope their project from PWD, so without this `claude` answered as if it
      // were still running in whatever directory started the bot.
      env: { ...process.env, ...env, PWD: cwd },
      ...(extra.signal ? { signal: extra.signal } : {}),
    };
    const child = execFile(expandHome(command), args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error(`${command}: ${stderr || error.message}`), { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    // The prompt is an argument; an open stdin makes `codex exec` wait for more input until the timeout.
    child.stdin?.end();
  });

/**
 * Defaults matching what these CLIs actually accept (checked against each `--help`). Accounts and
 * wrappers that only exist on one machine (a second claude profile, ccds) belong in the config.
 */
export const presets: Record<string, AgentSpec> = {
  claude: {
    name: "claude",
    cmd: "claude",
    vendor: "anthropic",
    cap: 2,
    read: ["-p", "{{prompt}}", "--permission-mode", "plan", "{{tier}}", "--output-format", "json"],
    write: ["-p", "{{prompt}}", "--permission-mode", "acceptEdits", "{{tier}}", "--output-format", "json"],
    // `session_id` in the JSON result (checked against claude 2.x) is what `--resume` takes.
    resume: ["--resume", "{{session}}"],
    tiers: { scout: ["--model", "sonnet"], core: ["--model", "opus"] },
  },
  // agy spells it `--mode plan`; it has no `--permission-mode`, and passing one prints usage.
  agy: {
    name: "agy",
    cmd: "agy",
    vendor: "google",
    cap: 2,
    read: ["-p", "{{prompt}}", "--mode", "plan", "{{tier}}", "--output-format", "json"],
    write: ["-p", "{{prompt}}", "--mode", "accept-edits", "{{tier}}", "--output-format", "json"],
    tiers: { scout: ["--model", "gemini-3.8-flash-high"], core: ["--model", "gemini-4-argon-high"] },
  },
  // `-s read-only` is codex's sandbox policy; the tiers are empty so it runs its configured model.
  codex: {
    name: "codex",
    cmd: "codex",
    vendor: "openai",
    cap: 3,
    read: ["exec", "-s", "read-only", "{{tier}}", "{{prompt}}"],
    write: ["exec", "-s", "workspace-write", "{{tier}}", "{{prompt}}"],
    tiers: { scout: [], core: [] },
  },
};

/**
 * Config entries plus the presets they do not replace, with `extends` applied. `pool` is never
 * inherited: a second account that extends `claude` must not share the first one's quota.
 */
export function resolveAgents(configured: AgentConfig[] = []): AgentSpec[] {
  const byName = new Map(configured.map((entry) => [entry.name, entry]));
  const resolve = (entry: AgentConfig, seen: string[]): AgentSpec => {
    if (seen.includes(entry.name)) throw new Error(`agent ${entry.name} 的 extends 绕成圈了`);
    const { extends: parent, ...own } = entry;
    if (!parent) {
      if (!own.cmd) throw new Error(`agent ${entry.name} 没写 cmd（也没有 extends）`);
      return { ...own, cmd: own.cmd };
    }
    const configuredParent = parent === entry.name ? undefined : byName.get(parent);
    const base = configuredParent ? resolve(configuredParent, [...seen, entry.name]) : presets[parent];
    if (!base) throw new Error(`agent ${entry.name} extends 的 ${parent} 不存在`);
    const { pool: _inherited, ...inherited } = base;
    return { ...inherited, ...own, name: entry.name };
  };
  const resolved = configured.map((entry) => resolve(entry, []));
  const names = new Set(resolved.map((spec) => spec.name));
  return [...resolved, ...Object.values(presets).filter((preset) => !names.has(preset.name))];
}

export const poolOf = (spec: AgentSpec) => spec.pool ?? spec.name;
export const vendorOf = (spec: AgentSpec) => spec.vendor ?? spec.name;
export const capOf = (spec: AgentSpec) => spec.cap ?? 2;
/** Whether `session` can be continued on this spec. */
export const canResume = (spec: AgentSpec) => Boolean(spec.resume ?? spec.resumeArgs);

export type ExpandOptions = { session?: string; mode?: Mode; tier?: string };

export function expand(spec: AgentSpec, prompt: string, options: ExpandOptions = {}): string[] {
  const { session, mode = "read", tier } = options;
  const plain = mode === "write" ? spec.write : (spec.read ?? spec.args);
  if (mode === "write" && !plain) throw new Error(`${spec.name} 没有 write 模板`);
  const legacyResume = session && mode === "read" ? spec.resumeArgs : undefined;
  const template = legacyResume ?? [...(plain ?? ["{{prompt}}"]), ...(session && spec.resume ? spec.resume : [])];
  return template.flatMap((arg) =>
    arg === "{{tier}}"
      ? ((tier ? spec.tiers?.[tier] : undefined) ?? [])
      : [arg.split("{{prompt}}").join(prompt).split("{{session}}").join(session ?? "")],
  );
}

function parsed(stdout: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(stdout.trim()) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The conversation id a JSON-speaking CLI reports, so a revision can continue it. */
export function extractSession(stdout: string): string | undefined {
  const id = parsed(stdout)?.session_id ?? parsed(stdout)?.sessionId;
  return typeof id === "string" && id ? id : undefined;
}

/** What the run cost in USD, when the CLI says (claude's `total_cost_usd`). No price table of our own. */
export function extractCost(stdout: string): number | undefined {
  const cost = parsed(stdout)?.total_cost_usd;
  return typeof cost === "number" && Number.isFinite(cost) ? cost : undefined;
}

/**
 * Every CLI wraps its answer in its own envelope: claude uses `result`, agy `response`
 * (verified against both), some use `text`/`message`. Unknown shapes fall back to the raw
 * stdout so a new CLI still answers, just verbosely.
 */
export function extractOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return "";
  const json = parsed(trimmed);
  if (json) {
    for (const key of ["result", "response", "text", "message", "output"]) {
      const value = json[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    if (typeof json.error === "string") return json.error.trim();
  }
  return trimmed;
}

export type AgentOptions = ExpandOptions & { timeoutSec?: number; signal?: AbortSignal };

/**
 * Runs one agent on one prompt in `cwd`, continuing `session` when the CLI can.
 * Never throws: failures come back as `ok: false`.
 */
export async function runAgent(
  spec: AgentSpec,
  prompt: string,
  cwd: string,
  run: RunCmd = execRun,
  options: AgentOptions = {},
): Promise<AgentRun> {
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  let command = spec.cmd;
  try {
    const args = expand(spec, prompt, options);
    command = [spec.cmd, ...args].join(" ");
    // A plan-mode pass over a repo the size of my-ios-app routinely needs more than 5 minutes.
    const timeoutMs = (options.timeoutSec ?? spec.timeoutSec ?? 900) * 1000;
    const { stdout, stderr } = await run(spec.cmd, args, timeoutMs, cwd, {
      ...(spec.env ? { env: spec.env } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const output = extractOutput(stdout) || extractOutput(stderr);
    log.info("agent finished", { agent: spec.name, tier: options.tier, seconds: seconds(), cwd });
    return { ok: true, output, seconds: seconds(), command, session: extractSession(stdout), cost: extractCost(stdout) };
  } catch (error) {
    const detail = extractOutput(String((error as { stdout?: string }).stdout ?? "")) || String(error);
    log.warn("agent failed", { agent: spec.name, error: detail.slice(0, 200) });
    return { ok: false, output: detail, seconds: seconds(), command };
  }
}

/** Whether the CLI is on PATH — "codex 没装" beats a confusing spawn error. */
export async function available(spec: AgentSpec): Promise<boolean> {
  try {
    await execRun("which", [expandHome(spec.cmd)], 5_000, process.cwd());
    return true;
  } catch {
    return false;
  }
}
