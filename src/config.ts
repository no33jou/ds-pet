import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentConfig } from "./work/agent.ts";
import type { LaneName } from "./work/triage.ts";

export type Endpoint = { host: string; port: number };

export type Platform = "ios" | "android" | "mac" | "web" | "backend";

export type WorkKind = "bug" | "todo";

export type TableConfig = {
  tableId: string;
  titleField: string;
  statusField: string;
  priorityField: string;
  platformField: string;
  reporterField?: string;
  /** Who owns the work: 指派人 on bugs, 开发 on requirements. Enables「我的任务」. */
  assigneeField?: string;
  detailField?: string;
  /** User fields whose people are told to verify when a PR naming the record merges: PM / 设计 on requirements, 提交人 on bugs. */
  verifierFields?: string[];
  /** Waiting-for-acceptance states shown on the 看板 beside activeStates: 验收中 / 待验收. */
  reviewStates?: string[];
  /** Link field 拆分 sets on each child requirement: 父记录. */
  parentField?: string;
  /** Attachment field a report's pictures and videos go to: 截图或视频 on bugs, 参考图 on requirements. */
  attachmentField?: string;
  /** Attachment field for other files (logs…): 附件 on requirements; bugs have none and use attachmentField. */
  fileField?: string;
  initialStatus: string;
  activeStates: string[];
  platforms: Partial<Record<Platform, string>>;
};

export type LaneConfig = {
  /** A key of the backends' `tiers`, e.g. `scout` / `core`. Absent: each backend's default model. */
  tier?: string;
  /** Backends to try, first choice first. Absent: `work.default`. */
  use?: string[];
  timeoutSec?: number;
  /** Higher starts first when backends are full. */
  priority?: number;
};

export type WorkspaceConfig = {
  name: string;
  /** `~` is expanded. */
  cwd: string;
  /** SPB/SPT records on these platforms go to this workspace. */
  platforms?: Platform[];
  /** Other names people use for it in chat, e.g. `iOS`. */
  aliases?: string[];
  /** Overrides `work.default` for this workspace. */
  agent?: string;
};

export type Config = {
  owner: { sunnyUserId: string; displayName: string };
  sunny: {
    /** Unused since the IM server owns the connection; old files keep them. */
    rpc?: Endpoint;
    connect?: Endpoint;
    clientVersion?: string;
    clientBuild?: string;
    acceptLanguage?: string;
    /** The only groups ds-pet speaks, observes or proactively posts in. Sunny has no get-group-by-id RPC, so names live here. */
    groups: {
      id: string;
      name: string;
      /** Which `## 语气：…` section of the persona speaks here, e.g. `工作群`. Defaults to `闲聊群`. */
      tone?: string;
      /** Whether the fish may chime in here unasked (`@大肥鱼 /freeChat on|off`). Defaults to tone ≠ 工作群. */
      freeChat?: boolean;
    }[];
    staleAfterSec: number;
  };
  /** How to start the IM MCP server (README「IM 接入」). Required. */
  im?: { command: string[] };
  deepseek: { baseURL: string; model: string; keychainService: string };
  /**
   * Screenshots → text. Any OpenAI-compatible vision endpoint; baseURL and
   * keychainService default to DeepSeek's. Absent = images are ignored as before.
   */
  vision?: { model: string; baseURL?: string; keychainService?: string };
  /** Public web queries in chat; local roots only in the owner DM. Restart after editing. */
  query?: { web?: boolean; roots?: { name: string; path: string }[] };
  persona: { path: string; maxChars: number };
  memory: { recentMessages: number; recallPerScope: number; groupHalfLifeDays: number; /** Cap on one turn's 「你记得的」 block; absent = 1200. */ recallMaxChars?: number };
  secretary: {
    dryRun: boolean;
    digestAt: string;
    /** How the team writes records (skills/sunny-base/SKILL.md); given to the model when it drafts or splits. */
    skill?: string;
    /** Weekly board to the owner, e.g. `Fri 17:30`. Absent = none. */
    weeklyAt?: string;
    larkIdentity: "user" | "bot";
    /** Sunny uid → 飞书 open_id. Seeds and overrides the learned mapping. */
    larkUserMap: Record<string, string>;
    /** Sunny uid → GitHub login. The owner's own is read from `gh api user` when absent. */
    githubUserMap?: Record<string, string>;
    /** Force the 提交人 open_id instead of asking `lark-cli auth status`. */
    submitter?: string;
    /** 测试 by platform (Sunny uids), told alongside verifierFields; the tables have no 测试 column. `default` covers the rest. */
    qa?: Partial<Record<Platform | "default", string[]>>;
    base: { token: string } & Record<WorkKind, TableConfig>;
    /**
     * Cards and previews in the owner DM drawn as OpenUI cards (src/secretary/openui.ts). Needs the
     * owner's Sunny client to have the OpenUI tweak on; otherwise the DM shows the source. Off unless true.
     */
    openuiCards?: boolean;
  };
  /**
   * The Worker layer. Hot-reloaded: editing this section takes effect
   * without a restart, and `work …` commands in the owner DM rewrite it.
   */
  work?: {
    /** Off unless true: only then does `@大肥鱼 work …` start an agent. */
    enabled?: boolean;
    /** Agent used by workspaces that name none. */
    default?: string;
    /** Legacy single directory; read as one workspace named `default` when `workspaces` is absent. */
    cwd?: string;
    /** How many agents may run at once across every pool (default 4). Over it a task waits its turn. */
    maxConcurrent?: number;
    /** How many tasks may wait for a free backend (default 10). Over it a task is refused. */
    maxQueued?: number;
    /** Per lane (ask / light / heavy): which model tier it needs and which backends to try, in order. */
    lanes?: Partial<Record<LaneName, LaneConfig>>;
    /** Repos the agent can be pointed at. The first one is the default. */
    workspaces?: WorkspaceConfig[];
    /** Coding-agent backends beyond (or overriding) the built-in presets; `extends` reuses one. */
    agents?: AgentConfig[];
    /** PR opened / merged → a line in the group. Polling only runs when this block exists. */
    github?: { pollSec?: number; notifyGroup?: string };
  };
  /** Sticker reactions. `observe` lets the fish chime in silently in groups it was not asked in. */
  reactions?: {
    observe: boolean;
    /** At most one 围观 reaction per chat per this many seconds. */
    cooldownSec: number;
  };
  /** Voice out: speak the reply when the incoming message was voice or the model tags it `[[voice]]`. Off unless configured. */
  voice?: {
    replyWithVoice: boolean;
    /** Cap what gets spoken; long answers are cut to text only. */
    maxChars: number;
    /** Ignored since the IM server synthesizes (`send_voice`); old files keep them. */
    engine?: "edge" | "say";
    timbre?: string;
    rate?: string | number;
  };
  proactive: {
    enabled: boolean;
    tickSec: number;
    quietHours: { from: string; to: string };
    dailyCap: number;
    cooldownMin: number;
    quietIfActiveMin: number;
  };
};

/** The config file everything reads; also the one `work …` commands rewrite. */
export function configPath(): string {
  return process.env.DS_PET_CONFIG ?? "config/ds-pet.json";
}

/**
 * Rewrites the config file in place for owner commands (`work …`, `@大肥鱼 /init`): read, mutate,
 * write a tmp file, rename. A mutate that throws writes nothing.
 */
export function rewriteConfig(path: string, mutate: (config: Config) => void) {
  const config = JSON.parse(readFileSync(path, "utf8")) as Config;
  mutate(config);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Runtime data (memory db, plans, logs). Never inside the repo; IM credentials live with the IM server. */
export const dataDir = process.env.DS_PET_HOME ?? join(homedir(), ".ds-pet");

/**
 * `requireOwner: false` is for tools that run before the owner uid is known (ops/probe-web.ts).
 * Everything else needs a real one, so it fails with a message that says how to get it.
 */
export function loadConfig(
  path = configPath(),
  { requireOwner = true } = {},
): Config {
  const file = resolve(path);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new Error(`${path} 不存在。先复制一份：cp config/ds-pet.example.json config/ds-pet.json`);
  }
  const config = JSON.parse(raw) as Config;
  if (requireOwner && !/^\d+$/.test(config.owner?.sunnyUserId ?? "")) {
    throw new Error(
      `owner.sunnyUserId 还没填（现在是 "${config.owner?.sunnyUserId}"）。\n` +
        `填你自己（owner）在 IM 里的用户 id，写进 ${path} 再启动。`,
    );
  }
  return config;
}

/**
 * 大肥鱼 must be its own Sunny account: 候选卡、日报、查询 全是 owner 和它之间的私聊，
 * 同一个账号既发不出去也收不回来。 Returns the reason, or undefined when the two differ.
 */
export function accountConflict(botUid: string, ownerUid: string): string | undefined {
  if (!/^\d+$/.test(ownerUid) || botUid !== ownerUid) return undefined;
  return [
    `机器人不能和 owner 是同一个 Sunny 账号（都是 ${botUid}）。`,
    "IM server 现在登录的是 owner 自己，换成机器人那个账号重新登录 IM server。",
  ].join("\n");
}
