import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "../brain/deepseek.ts";
import type { Platform } from "../config.ts";
import { logger } from "../log.ts";
import { summaryKey } from "../memory/learner.ts";
import type { Store, WorkRun } from "../memory/store.ts";
import type { LarkBase } from "../secretary/bitable.ts";
import { kindLabel } from "../secretary/cards.ts";
import { chatFromKey, chatKey, type Chat, type InboundMessage } from "../sunny/inbound.ts";
import { parseThreadId, threadRefIn } from "../thread/ref.ts";
import { available as installed, canResume, capOf, poolOf, runAgent, type AgentSpec, type RunCmd } from "./agent.ts";
import { conclusionOf, parsePlanReply, parseWorkCommand, type WorkCommand } from "./commands.ts";
import { classifyFailure, cooldownUntil, explain, pick, worthWaiting } from "./route.ts";
import { agentOf, candidatesFor, specFor, type Lane, type WorkSettings, type WorkState, type Workspace } from "./settings.ts";
import { laneLabel, laneNames, laneOf, laneOverride, triage, type LaneName } from "./triage.ts";

const log = logger("worker");

/** A plan longer than this is cut in the DM; the whole thing is in the plans directory. */
export const maxPlanChars = 3000;
const maxContextChars = 8000;
/** A run that keeps hitting dead accounts stops after this many backends. */
const maxRoutes = 3;
/** A backend that is not logged in stays out until the owner says 「work 恢复」, or this long. */
const authCooldownMs = 6 * 60 * 60_000;
const cooldownKey = "work.cooldown";
const statsDays = 30;

export type Say = (chat: Chat, text: string, replyTo?: string) => Promise<void>;

const clip = (text: string, max: number) => {
  const flat = text.trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, " "), max);
const clock = (ms: number) => new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

const readOnly = "你是 研发团队的 Worker，这次只读：不改任何文件、不提交、不开 PR、不写多维表格。";

/** What each lane asks of the agent. The task and its context follow. */
const headers: Record<LaneName, string> = {
  ask: `${readOnly}
直接回答问题：第一行写「结论：」加一句话，不超过 100 字；后面是依据，每条带「文件路径:行号」。
全文不超过 600 字。查不到就直说缺什么，别编。`,
  light: `${readOnly}
这是一个小改动（文案、颜色、间距这一类）。给出短 plan：
第一行写「结论：」加一句话，不超过 100 字；然后逐条写「文件路径:行号 → 现在是什么 → 改成什么」，最后一行写怎么验证。
如果要改的超过 3 个文件，或者要动逻辑，就不是小改动：只输出一行「升级：」加原因，别的不用写。`,
  heavy: `${readOnly}
做三件事：
1. 分析问题，找到根因，给出代码位置；
2. 评估影响范围、风险和改动量；
3. 给出可执行的实施 plan：改哪些文件、怎么改、怎么验证。
输出：第一行写「结论：」加一句话，不超过 100 字；后面是完整 plan。资料不够就直说缺什么，别编。`,
};

/** `升级：要动 4 个文件` as a light plan's first line: the agent says the task is not light. */
function upgradeReason(output: string): string | undefined {
  const first = output.split("\n").map((line) => line.replace(/^[#>*\s-]+/, "").replace(/\*\*/g, "").trim()).find(Boolean) ?? "";
  const match = /^升级\s*[:：]\s*(.*)$/.exec(first);
  return match ? match[1] || "比看起来复杂" : undefined;
}

/**
 * Where a task runs: a workspace named in the text (name or alias) beats the platform of the
 * record it is about, which beats the first workspace.
 */
export function pickWorkspace(state: WorkState, text: string, platforms: Platform[]): Workspace {
  const lower = text.toLowerCase();
  const named = state.workspaces.find((workspace) =>
    [workspace.name, ...workspace.aliases].some((word) =>
      new RegExp(`(^|[^a-z0-9])${word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(lower),
    ),
  );
  const byPlatform = state.workspaces.find((workspace) => workspace.platforms.some((platform) => platforms.includes(platform)));
  return named ?? byPlatform ?? state.workspaces[0]!;
}

type PoolDeps = {
  settings: Pick<WorkSettings, "current" | "update">;
  store: Store;
  base: Pick<LarkBase, "byPublicId">;
  /** Sends and logs a line, the same way every other reply goes out. */
  say: Say;
  owner: { id: bigint; name: string };
  selfId: bigint;
  /** Where every plan is written in full: `<dir>/P5.md`. */
  plansDir: string;
  /** Sorts a task into a lane. Without one every task is `heavy`. */
  model?: Pick<Model, "completeJSON">;
  run?: RunCmd;
  available?: (spec: AgentSpec) => Promise<boolean>;
  /** The wait between retries of a network failure; tests skip it. */
  sleep?: (ms: number) => Promise<void>;
};

type Active = { agent: AgentSpec; abort: AbortController; resumed: boolean };

/**
 * The Worker layer: read-only agent runs. A task is sorted into a lane —
 * `ask` answers straight away, `light` and `heavy` end in a plan the owner reviews — and waits
 * in a queue until one of the lane's backends has room. Which backend is `route.ts`'s decision;
 * this class keeps the queue, moves a run to the next backend when an account is out of quota,
 * and reports. Approving a plan announces it — writing the code stays with a person.
 *
 * A run in `queued` / `running` / `revising` that is not in `#active` is waiting, so a restart
 * simply finds its interrupted runs waiting and starts them again.
 */
export class WorkPool {
  #deps: PoolDeps;
  #active = new Map<number, Active>();
  #jobs = new Set<Promise<void>>();
  #pumping: Promise<void> = Promise.resolve();
  #installed = new Map<string, { ok: boolean; at: number }>();
  /** Why a run left its last backend, for the day no other backend takes it. */
  #lastError = new Map<number, string>();

  constructor(deps: PoolDeps) {
    this.#deps = deps;
    const interrupted = deps.store.runsWithStatus(["queued", "running", "revising"]);
    if (interrupted.length > 0) {
      log.warn("runs interrupted by a restart go back in the queue", { runs: interrupted.map((run) => run.id) });
      void this.#pump();
    }
  }

  get enabled(): boolean {
    return this.#deps.settings.current().enabled;
  }

  /** Resolves once every background run has finished. For tests and probes. */
  async settled() {
    for (;;) {
      await this.#pumping;
      if (this.#jobs.size === 0) return;
      await Promise.all([...this.#jobs]);
    }
  }

  /** Every minute: a pool whose cooldown ended may take what was waiting for it. */
  tick(): Promise<void> {
    return this.#pump();
  }

  /** Take one task. The ack (started, queued or refused) is sent before this resolves; the result comes later. */
  async start(text: string, message: InboundMessage) {
    const { store, say, owner } = this.#deps;
    const state = this.#deps.settings.current();
    const replyTo = message.chat.kind === "group" ? message.id : undefined;
    if (!state.enabled) return say(message.chat, "work 现在关着，私聊我「work 开」再派", replyTo);
    const asked = text.replace(/^work\s+/i, "").trim();
    const override = laneOverride(asked);
    const task = override?.task ?? asked;
    const context = await this.#context(task, message);
    const body = `## 任务\n${task}\n\n${context.sections.join("\n\n")}`;
    const verdict = override ? { lane: override.lane, reason: "" } : await triage(task, clip(context.sections.join("\n\n"), 800), this.#deps.model);
    // Checked after the lookups: tasks arriving together must not all slip under the cap.
    const waiting = this.#waiting();
    if (waiting.length >= state.maxQueued) return say(message.chat, `排着 ${waiting.length} 单了，清一清再派（work 状态）`, replyTo);
    const workspace = pickWorkspace(state, task, context.platforms);
    const id = store.addRun({
      workspace: workspace.name,
      prompt: clip(body, maxContextChars),
      threadId: context.threadId ?? null,
      originChat: chatKey(message.chat),
      originMessageId: replyTo ?? null,
      lane: verdict.lane,
      priority: state.lanes[verdict.lane].priority + (context.urgent ? 5 : 0),
    });
    await this.#pump();
    const run = store.workRun(id)!;
    // No backend could ever take it: the pump has already said why.
    if (run.status === "failed") return;
    const label = `${laneLabel[run.lane]}${verdict.reason ? ` · ${verdict.reason}` : ""}`;
    const detour = run.routeNote ? `；${run.routeNote}` : "";
    if (!this.#active.has(id)) {
      const ahead = this.#waiting().filter((other) => other.id !== id).length + this.#active.size;
      return say(message.chat, `P${id} 排队中（${label}）：${workspace.name}，前面 ${ahead} 单${detour}`, replyTo);
    }
    const after = run.lane === "ask" ? "查完直接回这里" : `plan 出来给 ${owner.name} 审`;
    await say(message.chat, `P${id} 开工（${label}）：${workspace.name} · ${run.agent}，${after}${detour}`, replyTo);
  }

  /**
   * The owner steering the layer: `work …` commands anywhere, plan reviews (`dm`) in the DM.
   * Returns the answer, or undefined when the text is not for the pool.
   */
  async control(text: string, options: { dm: boolean }): Promise<string | undefined> {
    const command = parseWorkCommand(text);
    if (command) return this.#command(command);
    if (!options.dm) return undefined;
    const reply = parsePlanReply(text);
    if (!reply) return undefined;
    const run = reply.runId !== undefined ? this.#deps.store.workRun(reply.runId) : this.#deps.store.runsWithStatus(["review"]).at(-1);
    // No plan waiting: 「通过」 is just a word, let the secretary or chat have it.
    if (!run) return reply.runId !== undefined ? `没有 P${reply.runId} 这一单` : undefined;
    const live = run.status === "queued" || run.status === "running" || run.status === "revising";
    if (reply.action === "cancel" && (live || run.status === "review")) return this.#cancel(run);
    if (reply.action === "upgrade" && (run.status === "queued" || run.status === "review")) {
      if (run.lane === "heavy") return `P${run.id} 已经是重任务了`;
      this.#upgrade(run);
      await this.#pump();
      return `P${run.id} 按重任务重出 plan${this.#active.has(run.id) ? `（${this.#active.get(run.id)!.agent.name}）` : "，排上了"}`;
    }
    if (run.status !== "review") return `P${run.id} 现在是「${statusLabel[run.status]}」，${live ? `要停回「P${run.id} 停」` : "不在待审"}`;
    switch (reply.action) {
      case "approve":
        return this.#approve(run);
      case "revise":
        return this.#revise(run, reply.note);
      default:
        return undefined;
    }
  }

  async #cancel(run: WorkRun): Promise<string> {
    this.#deps.store.updateRun(run.id, { status: "cancelled" });
    this.#active.get(run.id)?.abort.abort();
    await this.#pump();
    return `P${run.id} 关了`;
  }

  /** A light (or ask) run turns out to need the full treatment: back in the queue as heavy, on a fresh backend. */
  #upgrade(run: WorkRun) {
    const heavy = this.#deps.settings.current().lanes.heavy;
    this.#deps.store.updateRun(run.id, {
      status: "queued", lane: "heavy", priority: heavy.priority, agent: "", sessionId: null, tried: [], note: "", routeNote: "",
    });
  }

  // MARK: queue

  /** Runs that want a backend, most urgent first. A revision goes ahead of new work in its lane: someone is waiting on it. */
  #waiting(): WorkRun[] {
    const rank = (run: WorkRun) => run.priority + (run.status === "revising" ? 1 : 0);
    return this.#deps.store
      .runsWithStatus(["queued", "running", "revising"])
      .filter((run) => !this.#active.has(run.id))
      .sort((a, b) => rank(b) - rank(a) || a.id - b.id);
  }

  #busy(): Map<string, number> {
    const busy = new Map<string, number>();
    for (const { agent } of this.#active.values()) busy.set(poolOf(agent), (busy.get(poolOf(agent)) ?? 0) + 1);
    return busy;
  }

  /** Pool → cooldown end and reason, kept in the store so a restart does not hammer a dead account. */
  #cooldowns(now = Date.now()): Record<string, { until: number; why: string }> {
    let saved: Record<string, { until: number; why: string }> = {};
    try {
      saved = JSON.parse(this.#deps.store.get(cooldownKey) ?? "{}") as typeof saved;
    } catch {
      // unreadable: start clean
    }
    return Object.fromEntries(Object.entries(saved).filter(([, entry]) => entry.until > now));
  }

  #cool(pool: string, until: number, why: string) {
    this.#deps.store.set(cooldownKey, JSON.stringify({ ...this.#cooldowns(), [pool]: { until, why } }));
    log.warn("pool cooling down", { pool, why, until: new Date(until).toISOString() });
  }

  async #isInstalled(spec: AgentSpec): Promise<boolean> {
    const cached = this.#installed.get(spec.cmd);
    if (cached && Date.now() - cached.at < 60_000) return cached.ok;
    const ok = await (this.#deps.available ?? installed)(spec);
    this.#installed.set(spec.cmd, { ok, at: Date.now() });
    return ok;
  }

  /** One pump at a time, so two finishing runs cannot both hand out the same slot. */
  #pump(): Promise<void> {
    this.#pumping = this.#pumping.then(() => this.#pumpOnce()).catch((error) => log.error("pump failed", { error: String(error) }));
    return this.#pumping;
  }

  async #pumpOnce() {
    const waiting = this.#waiting();
    if (waiting.length === 0) return;
    const state = this.#deps.settings.current();
    const have = new Set<string>();
    for (const spec of state.agents) if (await this.#isInstalled(spec)) have.add(spec.name);
    const now = Date.now();
    const cooling = new Map(Object.entries(this.#cooldowns(now)).map(([pool, entry]) => [pool, entry.until]));
    for (const run of waiting) {
      if (this.#active.size >= state.maxConcurrent) return;
      const workspace = state.workspaces.find((candidate) => candidate.name === run.workspace);
      if (!workspace) {
        await this.#fail(run, `工作区 ${run.workspace} 已经不在配置里了，重新派一单吧`);
        continue;
      }
      const lane = state.lanes[run.lane];
      const route = pick({
        // The backend it ran on last goes first: its session holds what it already explored.
        candidates: [...(run.agent ? [run.agent] : []), ...candidatesFor(state, workspace, run.lane)],
        agents: state.agents,
        mode: "read",
        ...(lane.tier ? { tier: lane.tier } : {}),
        installed: (spec) => have.has(spec.name),
        busy: this.#busy(),
        cooling,
        now,
        tried: run.tried,
      });
      const note = explain(route.skipped);
      if (route.agent) this.#launch(run, route.agent, workspace, lane, note);
      else if (worthWaiting(route)) this.#deps.store.updateRun(run.id, { routeNote: note });
      else await this.#fail(run, `${this.#lastError.get(run.id) ?? "没有能接的 agent"}（${note}）`);
    }
  }

  #launch(run: WorkRun, agent: AgentSpec, workspace: Workspace, lane: Lane, note: string) {
    const revising = run.status === "revising";
    // Continuing the agent's own session keeps its exploration and costs far fewer tokens.
    const session = agent.name === run.agent && run.sessionId && canResume(agent) ? run.sessionId : undefined;
    const fresh = `${headers[run.lane]}\n\n${run.prompt}`;
    const prompt = !revising
      ? fresh
      : session
        ? `owner 的修改意见：${run.note}\n按意见改 plan，仍然只读。输出完整的新 plan，第一行「结论：」。`
        : `${fresh}\n\n## 上一版 plan\n${clip(run.plan, maxPlanChars)}\n\n## owner 的修改意见\n${run.note}\n按意见改，输出完整的新 plan。`;
    const abort = new AbortController();
    this.#active.set(run.id, { agent, abort, resumed: Boolean(session) });
    this.#deps.store.updateRun(run.id, {
      status: revising ? "revising" : "running",
      agent: agent.name,
      routeNote: note,
      ...(session ? {} : { sessionId: null }),
    });
    const job = this.#execute(run.id, agent, workspace, lane, prompt, session, abort.signal)
      .catch((error) => log.error("work run failed to report", { run: run.id, error: String(error) }))
      .finally(() => this.#jobs.delete(job));
    this.#jobs.add(job);
  }

  async #execute(id: number, agent: AgentSpec, workspace: Workspace, lane: Lane, prompt: string, session: string | undefined, signal: AbortSignal) {
    const { store } = this.#deps;
    const sleep = this.#deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const options = { ...(session ? { session } : {}), ...(lane.tier ? { tier: lane.tier } : {}), timeoutSec: lane.timeoutSec, signal };
    let result = await runAgent(agent, prompt, workspace.cwd, this.#deps.run, options);
    // A dropped connection is nobody's fault: the same backend, twice more, 5s then 10s apart.
    for (let attempt = 0; attempt < 2 && !result.ok && !signal.aborted && classifyFailure(result.output, agent) === "transient"; attempt += 1) {
      await sleep(5_000 * 2 ** attempt);
      result = await runAgent(agent, prompt, workspace.cwd, this.#deps.run, options);
    }
    this.#active.delete(id);
    const run = store.workRun(id)!;
    // 「P5 停」 while it ran: nothing to report.
    if (run.status !== "cancelled") {
      store.updateRun(id, { seconds: run.seconds + result.seconds, ...(result.cost !== undefined ? { cost: (run.cost ?? 0) + result.cost } : {}) });
      const output = result.output.trim();
      if (result.ok && output) await this.#succeeded(run, agent, workspace, output, result.seconds, result.session);
      else await this.#stumbled(run, agent, output);
    }
    await this.#pump();
  }

  /** A run came back without an answer. Out of quota or logged out: the pool rests and the run moves on; otherwise it failed. */
  async #stumbled(run: WorkRun, agent: AgentSpec, output: string) {
    const { store, say, owner } = this.#deps;
    const why = oneLine(output || "没有输出", 80);
    const kind = output ? classifyFailure(output, agent) : "task";
    if (kind !== "quota" && kind !== "auth") return this.#fail(run, why);
    const now = Date.now();
    const until = kind === "quota" ? cooldownUntil(output, now) : now + authCooldownMs;
    this.#cool(poolOf(agent), until, kind === "quota" ? "额度用完" : "登录失效");
    if (kind === "auth") {
      await say({ kind: "dm", userId: owner.id }, `${agent.name} 登录失效了：${why}\n先停用到 ${clock(until)}，处理好回「work 恢复」`);
    }
    const tried = [...run.tried, agent.name];
    this.#lastError.set(run.id, why);
    if (tried.length >= maxRoutes) return this.#fail(run, `${why}（换了 ${tried.join("、")} 都不行）`);
    // Still `running` / `revising` and no longer active: the pump finds it the next backend.
    store.updateRun(run.id, { tried, sessionId: null });
  }

  /** A first pass that fails is over; a revision that fails leaves the previous plan waiting for review. */
  async #fail(run: WorkRun, why: string) {
    const { store, say, owner } = this.#deps;
    this.#lastError.delete(run.id);
    const origin = chatFromKey(run.originChat);
    const ownerDm: Chat = { kind: "dm", userId: owner.id };
    if (run.status === "revising" && run.plan) {
      store.updateRun(run.id, { status: "review" });
      await say(ownerDm, `P${run.id} 这次修改没跑成：${why}\n上一版还在待审`);
      return;
    }
    store.updateRun(run.id, { status: "failed" });
    await say(origin ?? ownerDm, `P${run.id} 没跑成：${why}`, run.originMessageId ?? undefined);
  }

  async #succeeded(run: WorkRun, agent: AgentSpec, workspace: Workspace, output: string, seconds: number, session: string | undefined) {
    const { store, say, owner, plansDir } = this.#deps;
    const origin = chatFromKey(run.originChat);
    const replyTo = run.originMessageId ?? undefined;
    const ownerDm: Chat = { kind: "dm", userId: owner.id };
    const reason = run.lane === "light" ? upgradeReason(output) : undefined;
    if (reason) {
      this.#upgrade(run);
      await say(ownerDm, `P${run.id} 不是小改动（${oneLine(reason, 80)}），按重任务重出 plan`);
      return;
    }
    const summary = conclusionOf(output);
    const done = run.lane === "ask";
    store.updateRun(run.id, { status: done ? "done" : "review", plan: output, summary, sessionId: session ?? run.sessionId });
    this.#lastError.delete(run.id);
    const file = join(plansDir, `P${run.id}.md`);
    try {
      mkdirSync(plansDir, { recursive: true });
      writeFileSync(file, `# P${run.id} · ${workspace.name} · ${agent.name}\n\n${output}\n`);
    } catch (error) {
      log.warn("plan file not written", { run: run.id, error: String(error) });
    }
    const body = output.length > maxPlanChars ? `${output.slice(0, maxPlanChars)}…\n（全文：${file}）` : output;
    const stamp = `${workspace.name} · ${agent.name} · ${seconds}s`;
    if (done) {
      // Nobody reviews an answer: it goes straight back to whoever asked.
      await say(origin ?? ownerDm, `P${run.id}（${stamp}）\n${body}`, replyTo);
      return;
    }
    const hint = run.lane === "light" ? "；没这么简单就回「升级」" : "";
    await say(ownerDm, `P${run.id} plan（${stamp}）\n${body}\n\n回「通过」「改 …」「算了」（P${run.id}）${hint}`);
    const fromOwnerDm = origin?.kind === "dm" && origin.userId === owner.id;
    // A revision only goes to the DM; the group heard about the first version.
    if (run.status === "running" && origin && !fromOwnerDm) await say(origin, `P${run.id} plan 好了：${summary}，${owner.name} 审核中`, replyTo);
  }

  // MARK: review

  async #approve(run: WorkRun): Promise<string> {
    const { store, say, selfId } = this.#deps;
    store.updateRun(run.id, { status: "approved" });
    const origin = chatFromKey(run.originChat);
    const inGroup = origin?.kind === "group";
    if (origin && inGroup) await say(origin, `P${run.id} plan 通过 ✅：${run.summary}`, run.originMessageId ?? undefined);
    if (run.threadId) {
      // The Thread's brief (「SPB-0123 怎么样了」) now shows the approved plan.
      store.attachThreadEvent({
        threadId: run.threadId,
        messageId: `run:${run.id}:approved`,
        chat: run.originChat,
        speakerId: selfId.toString(),
        speakerName: "大肥鱼",
        text: `P${run.id} plan 通过：${run.summary}`,
        at: Date.now(),
      });
    }
    return `P${run.id} 通过${inGroup ? "，群里说了" : ""}。照 plan 动手吧（make pr 会把进度写回表格）`;
  }

  async #revise(run: WorkRun, note: string): Promise<string> {
    this.#deps.store.updateRun(run.id, { status: "revising", note, revisions: run.revisions + 1, tried: [] });
    await this.#pump();
    const active = this.#active.get(run.id);
    const now = this.#deps.store.workRun(run.id)!;
    if (active) return `P${run.id} 按意见重做中（${active.agent.name}${active.resumed ? "，接着上次的会话" : ""}）…`;
    return now.status === "revising" ? `P${run.id} 的修改排上了（${now.routeNote || "都在忙"}）` : `P${run.id} 这次改不了，上一版还在待审`;
  }

  /**
   * Inline & Spill: what the agent gets besides the task — the message it
   * replies to, the record or card it is about, the Thread's discussion and earlier runs, and the
   * group's recent talk. A DM's summary never goes in: the conclusion may be posted to a group.
   */
  async #context(task: string, message: InboundMessage): Promise<{ sections: string[]; threadId?: string; platforms: Platform[]; urgent: boolean }> {
    const { store, base } = this.#deps;
    const sections: string[] = [];
    let platforms: Platform[] = [];
    let urgent = false;
    if (message.quoted?.text) sections.push(`## 被回复的消息\n${clip(message.quoted.text, 600)}`);

    const quotedThread = message.quoted ? store.threadForMessage(message.quoted.id) : undefined;
    const named = threadRefIn(task);
    const threadId = quotedThread ?? named;
    const ref = threadId ? parseThreadId(threadId) : undefined;
    if (ref?.kind === "work") {
      const found = await base.byPublicId(ref.publicId).catch((error) => {
        log.warn("record lookup failed", { threadId, error: String(error) });
        return undefined;
      });
      if (found) {
        const record = found.record;
        platforms = record.platforms;
        urgent = record.priority === "P0";
        sections.push(
          [
            `## 关联条目 ${record.publicId}（${kindLabel[found.kind]}）`,
            `标题：${oneLine(record.title, 150)}`,
            `状态：${record.status}${record.priority ? ` · ${record.priority}` : ""}${record.platforms.length ? ` · ${record.platforms.join("/")}` : ""}`,
            ...(record.detail ? [`描述：${clip(record.detail, 300)}`] : []),
          ].join("\n"),
        );
      }
    } else if (ref?.kind === "card") {
      const card = store.candidate(ref.id);
      if (card) {
        platforms = card.platforms;
        sections.push(
          [
            `## 候选卡 #${card.id}（疑似${kindLabel[card.kind]}，${card.reporterName} 报的）`,
            `标题：${card.title}`,
            `原话：${clip(card.quote, 300)}`,
            ...(card.detail ? [`细节：${clip(card.detail, 300)}`] : []),
          ].join("\n"),
        );
      }
    }
    if (threadId) {
      const events = store.recentThreadEvents(threadId, 10).filter((event) => event.text);
      if (events.length > 0) {
        sections.push(`## 围绕它的讨论\n${events.map((event) => `- ${event.speakerName || "？"}：${oneLine(event.text, 150)}`).join("\n")}`);
      }
      const runs = store.runsForThread(threadId, 5);
      if (runs.length > 0) {
        sections.push(`## 以前的 run\n${runs.map((run) => `- P${run.id} ${statusLabel[run.status]}：${run.summary || "（无结论）"}`).join("\n")}`);
      }
    }
    if (message.chat.kind === "group") {
      const summary = store.get(summaryKey(chatKey(message.chat)));
      const lines = store.recentChat(chatKey(message.chat), 11).filter((line) => line.messageId !== message.id).slice(-10);
      const recent = lines.map((line) => `- ${line.isSelf ? "大肥鱼" : line.speakerName}：${oneLine(line.text, 150)}`);
      if (summary || recent.length > 0) sections.push(`## 群里最近在聊\n${[summary, ...recent].filter(Boolean).join("\n")}`);
    }
    return { sections, ...(threadId ? { threadId } : {}), platforms, urgent };
  }

  async #command(command: WorkCommand): Promise<string> {
    const settings = this.#deps.settings;
    const state = settings.current();
    try {
      switch (command.kind) {
        case "status":
          return await this.#status(state);
        case "stats":
          return this.#stats();
        case "recover":
          this.#deps.store.set(cooldownKey, "{}");
          await this.#pump();
          return "冷却都清了，排队的重新派";
        case "toggle":
          settings.update((work) => void (work.enabled = command.enabled));
          return command.enabled ? "work 开了：owner 说「work 任务描述」就派（前面加 查 / 轻 / 重 可以指定档位）" : "work 关了";
        case "use": {
          const spec = specFor(state, command.agent);
          if (!spec) return `没有叫 ${command.agent} 的 agent（有：${state.agents.map((agent) => agent.name).join("/")}）`;
          if (!(await (this.#deps.available ?? installed)(spec))) return `${spec.cmd} 没装，先装上再切`;
          const first = (use: string[] | undefined, fallback: string[]) => [spec.name, ...(use ?? fallback).filter((name) => name !== spec.name)];
          if (!command.scope) {
            settings.update((work) => {
              work.default = spec.name;
              // With lanes configured the default alone decides nothing: put it first in each.
              for (const name of laneNames) if (work.lanes?.[name]?.use) work.lanes[name]!.use = first(work.lanes[name]!.use, []);
            });
            return `默认 agent 换成 ${spec.name}`;
          }
          const lane = laneOf(command.scope);
          if (lane) {
            settings.update((work) => {
              work.lanes ??= {};
              (work.lanes[lane] ??= {}).use = first(work.lanes[lane]!.use, state.lanes[lane].use);
            });
            return `${laneLabel[lane]}任务以后先找 ${spec.name}`;
          }
          const wanted = command.scope.toLowerCase();
          const workspace = state.workspaces.find((candidate) =>
            [candidate.name, ...candidate.aliases].some((word) => word.toLowerCase() === wanted),
          );
          if (!workspace) return `没有叫 ${command.scope} 的工作区（有：${state.workspaces.map((w) => w.name).join("/")}）`;
          settings.update((work) => {
            const entry = work.workspaces?.find((candidate) => candidate.name === workspace.name);
            if (entry) entry.agent = spec.name;
          });
          return `${workspace.name} 以后用 ${spec.name}`;
        }
      }
    } catch (error) {
      return `改不了：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async #status(state: WorkState): Promise<string> {
    const store = this.#deps.store;
    const running = [...this.#active.keys()].map((id) => store.workRun(id)!);
    const waiting = this.#waiting();
    const review = store.runsWithStatus(["review"]);
    const minutes = (run: WorkRun) => Math.max(1, Math.round((Date.now() - run.updatedAt) / 60_000));
    // Only the backends something points at: an unused preset is noise.
    const used = new Set([state.defaultAgent, ...state.workspaces.flatMap((workspace) => workspace.agent ?? []), ...laneNames.flatMap((name) => state.lanes[name].use)]);
    const busy = this.#busy();
    const cooling = this.#cooldowns();
    const pools = new Map<string, string>();
    for (const spec of state.agents.filter((agent) => used.has(agent.name))) {
      const pool = poolOf(spec);
      const rest = cooling[pool];
      const load = !(await this.#isInstalled(spec)) ? "没装" : rest ? `${rest.why}，到 ${clock(rest.until)}` : `${busy.get(pool) ?? 0}/${capOf(spec)}`;
      if (!pools.has(pool)) pools.set(pool, `${pool} ${load}`);
    }
    return [
      `work：${state.enabled ? "开" : "关"} · 默认 ${state.defaultAgent} · 同时最多 ${state.maxConcurrent} 单`,
      "工作区：",
      ...state.workspaces.map((workspace) => `- ${workspace.name} → ${agentOf(state, workspace)}（${workspace.cwd}）`),
      `车道：${laneNames.map((name) => `${laneLabel[name]}${state.lanes[name].tier ? ` ${state.lanes[name].tier}` : ""} → ${state.lanes[name].use.join("/")}`).join(" · ")}`,
      `在跑：${running.length === 0 ? "无" : running.map((run) => `P${run.id} ${laneLabel[run.lane]} ${run.workspace} · ${run.agent} ${minutes(run)} 分钟`).join("；")}`,
      `排队：${waiting.length === 0 ? "无" : waiting.map((run) => `P${run.id} ${laneLabel[run.lane]} ${run.workspace}${run.routeNote ? `（${run.routeNote}）` : ""}`).join("；")}`,
      `待审：${review.length === 0 ? "无" : review.map((run) => `P${run.id} ${oneLine(run.summary, 40)}`).join("；")}`,
      `额度池：${[...pools.values()].join(" · ")}`,
      `GitHub 通知：${state.github ? `每 ${state.github.pollSec}s` : "关（配置里加 work.github 打开）"}`,
    ].join("\n");
  }

  /** What the owner tunes the lane order by: how each backend actually did. */
  #stats(): string {
    const rows = this.#deps.store.runStats(Date.now() - statsDays * 24 * 60 * 60_000);
    if (rows.length === 0) return `近 ${statsDays} 天还没有跑过的单`;
    return [
      `近 ${statsDays} 天（车道 · agent：单数，成/败，平均耗时，被打回，花费）`,
      ...rows.map((row) => {
        const cost = row.cost > 0 ? `，$${row.cost.toFixed(2)}` : "";
        return `${laneLabel[row.lane as LaneName] ?? row.lane} · ${row.agent}：${row.runs} 单，成 ${row.ok} 败 ${row.failed}，平均 ${Math.round(row.seconds / row.runs)}s，改 ${row.revisions} 次${cost}`;
      }),
    ].join("\n");
  }
}

const statusLabel: Record<WorkRun["status"], string> = {
  queued: "排队",
  running: "在跑",
  review: "待审",
  revising: "修改中",
  approved: "已通过",
  done: "已回答",
  cancelled: "已取消",
  failed: "失败",
};
