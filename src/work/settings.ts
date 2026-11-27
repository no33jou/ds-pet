import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { rewriteConfig, type Config, type Platform } from "../config.ts";
import { logger } from "../log.ts";
import { presets, resolveAgents, type AgentSpec } from "./agent.ts";
import { laneNames, type LaneName } from "./triage.ts";

const log = logger("work-settings");

export type Workspace = { name: string; cwd: string; platforms: Platform[]; aliases: string[]; agent?: string };

export type Lane = { tier?: string; use: string[]; timeoutSec: number; priority: number };

/** Without a `lanes` section every lane runs the default agent on its default model. */
const laneDefaults: Record<LaneName, Pick<Lane, "timeoutSec" | "priority">> = {
  ask: { timeoutSec: 300, priority: 20 },
  light: { timeoutSec: 600, priority: 10 },
  heavy: { timeoutSec: 1800, priority: 0 },
};

/** The `work` section after defaults, legacy fields and validation. */
export type WorkState = {
  enabled: boolean;
  defaultAgent: string;
  /** Runs in flight across every pool. */
  maxConcurrent: number;
  maxQueued: number;
  /** Never empty; the first one is the default. */
  workspaces: Workspace[];
  /** Every usable backend: the configured ones (`extends` applied) and the presets they do not replace. */
  agents: AgentSpec[];
  lanes: Record<LaneName, Lane>;
  /** Absent: no GitHub polling. */
  github?: { pollSec: number; notifyGroup?: string };
};

type RawWork = NonNullable<Config["work"]>;

const expandHome = (path: string) => path.replace(/^~(?=$|\/)/, homedir());

/** Configured agents first, so a config entry can override a preset of the same name. */
export function specFor(state: Pick<WorkState, "agents">, name: string): AgentSpec | undefined {
  return state.agents.find((agent) => agent.name === name) ?? presets[name];
}

/** Who a run in this lane may go to, in order: the workspace's own agent, then the lane's list. */
export function candidatesFor(state: WorkState, workspace: Workspace, lane: LaneName): string[] {
  return [...new Set([...(workspace.agent ? [workspace.agent] : []), ...state.lanes[lane].use])];
}

export function agentOf(state: WorkState, workspace: Workspace): string {
  return workspace.agent ?? state.defaultAgent;
}

/**
 * Raw config → `WorkState`, or throws with a message fit for the owner's DM.
 * `exists` is injectable so tests do not depend on the machine's directories.
 */
export function normalizeWork(raw: RawWork | undefined, exists: (path: string) => boolean = existsSync): WorkState {
  const work = raw ?? {};
  const agents = resolveAgents(work.agents);
  const defaultAgent = work.default ?? "claude";
  const lanes = Object.fromEntries(
    laneNames.map((name): [LaneName, Lane] => {
      const lane = work.lanes?.[name] ?? {};
      return [name, { ...laneDefaults[name], ...lane, use: lane.use?.length ? lane.use : [defaultAgent] }];
    }),
  ) as Record<LaneName, Lane>;
  const listed = work.workspaces ?? [{ name: "default", cwd: work.cwd ?? process.cwd() }];
  if (listed.length === 0) throw new Error("work.workspaces 是空的，至少要有一个");
  const workspaces = listed.map((entry): Workspace => ({
    name: entry.name,
    cwd: resolve(expandHome(entry.cwd)),
    platforms: entry.platforms ?? [],
    aliases: entry.aliases ?? [],
    ...(entry.agent ? { agent: entry.agent } : {}),
  }));
  const names = new Set<string>();
  for (const workspace of workspaces) {
    if (!workspace.name) throw new Error("有个工作区没写 name");
    if (names.has(workspace.name)) throw new Error(`工作区 ${workspace.name} 重名了`);
    names.add(workspace.name);
    if (!exists(workspace.cwd)) throw new Error(`工作区 ${workspace.name} 的目录不存在：${workspace.cwd}`);
  }
  const state: WorkState = {
    enabled: work.enabled === true,
    defaultAgent,
    maxConcurrent: work.maxConcurrent ?? 4,
    maxQueued: work.maxQueued ?? 10,
    workspaces,
    agents,
    lanes,
    ...(work.github ? { github: { pollSec: work.github.pollSec ?? 300, notifyGroup: work.github.notifyGroup } } : {}),
  };
  if (!Number.isInteger(state.maxConcurrent) || state.maxConcurrent < 1) throw new Error("work.maxConcurrent 至少是 1");
  const unknown = (name: string) => new Error(`agent ${name} 既不在 work.agents 里也不是内置的（${Object.keys(presets).join("/")}）`);
  for (const name of [state.defaultAgent, ...workspaces.map((workspace) => workspace.agent)]) {
    if (name && !specFor(state, name)) throw unknown(name);
  }
  for (const name of laneNames) {
    const lane = lanes[name];
    if (!Number.isFinite(lane.timeoutSec) || lane.timeoutSec <= 0) throw new Error(`work.lanes.${name}.timeoutSec 得是正数`);
    for (const agent of lane.use) {
      const spec = specFor(state, agent);
      if (!spec) throw unknown(agent);
      // A lane that asks for a tier only lists backends that have it; no silent default model.
      if (lane.tier && !spec.tiers?.[lane.tier]) throw new Error(`work.lanes.${name} 要 ${lane.tier} 档，${agent} 的 tiers 里没有`);
    }
  }
  return state;
}

/**
 * The live `work` section of the config file. `current()` re-reads it when
 * the file changed, so a hand edit or a `work …` command applies without a restart; only this
 * section is hot — everything else still needs one. A bad edit keeps the last good state.
 */
export class WorkSettings {
  #path: string;
  #exists: (path: string) => boolean;
  #mtimeMs = -1;
  #state: WorkState;

  constructor(path: string, options: { exists?: (path: string) => boolean } = {}) {
    this.#path = resolve(path);
    this.#exists = options.exists ?? existsSync;
    this.#state = { ...normalizeWork({ cwd: "/" }, () => true), workspaces: [] };
    this.current();
  }

  current(): WorkState {
    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.#path).mtimeMs;
    } catch (error) {
      log.warn("config unreadable, keeping the last work settings", { error: String(error) });
      return this.#state;
    }
    if (mtimeMs === this.#mtimeMs) return this.#state;
    this.#mtimeMs = mtimeMs;
    try {
      const raw = (JSON.parse(readFileSync(this.#path, "utf8")) as Config).work;
      this.#state = normalizeWork(raw, this.#exists);
      log.info("work settings loaded", {
        enabled: this.#state.enabled,
        workspaces: this.#state.workspaces.map((workspace) => workspace.name),
      });
    } catch (error) {
      // First load failing leaves the worker off; a later one keeps what was working.
      log.warn("work settings rejected, keeping the previous ones", { error: String(error) });
    }
    return this.#state;
  }

  /**
   * Rewrites the `work` section on disk — the file stays the only source of truth. Validates
   * before writing, so a bad command changes nothing. Atomic: tmp file + rename.
   */
  update(mutate: (work: RawWork) => void): WorkState {
    let state!: WorkState;
    rewriteConfig(this.#path, (config) => {
      const work: RawWork = config.work ?? {};
      // Turn the legacy single `cwd` into a list first, so edits have somewhere to land.
      if (!work.workspaces) {
        work.workspaces = [{ name: "default", cwd: work.cwd ?? process.cwd() }];
        delete work.cwd;
      }
      mutate(work);
      state = normalizeWork(work, this.#exists);
      config.work = work;
    });
    this.#state = state;
    this.#mtimeMs = statSync(this.#path).mtimeMs;
    return state;
  }
}
