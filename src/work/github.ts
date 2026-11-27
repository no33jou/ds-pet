import type { Config, TableConfig, WorkKind } from "../config.ts";
import { logger } from "../log.ts";
import type { GithubUser, Person, Store } from "../memory/store.ts";
import type { LarkBase, RecordRef } from "../secretary/bitable.ts";
import { workRefsIn } from "../thread/ref.ts";
import { execRun, type RunCmd } from "./agent.ts";
import type { WorkSettings } from "./settings.ts";

const log = logger("github");

/** `gh pr list --json` fields we read. */
export type PullRequest = {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  /** `id` is the GitHub node_id, stable across renames. */
  author?: { id?: string; login?: string; is_bot?: boolean };
  body?: string;
};

export type PrEvent = { key: string; kind: "opened" | "merged"; pr: PullRequest; repo: string; refs: string[] };

const fields = "number,title,url,state,isDraft,createdAt,mergedAt,author,body";
/** Re-read a little before the cursor: search indexing lags, the dedupe table absorbs repeats. */
const overlapMs = 5 * 60 * 1000;

/**
 * PRs → the events a PM cares about: opened for review (not a draft) and merged, by people
 * (not bots), at or after `since`. Each carries every SPB/SPT its title or body names.
 * shortcut: a draft marked ready later is missed (createdAt is old); add `ready_for_review`
 * via the timeline API if that turns out to be how people open PRs.
 */
export function prEvents(prs: PullRequest[], since: number): PrEvent[] {
  return prs.flatMap((pr) => {
    if (pr.author?.is_bot) return [];
    const repo = /github\.com\/[^/]+\/([^/]+)\/pull\//.exec(pr.url)?.[1] ?? "";
    const refs = workRefsIn(`${pr.title}\n${pr.body ?? ""}`);
    const kinds: PrEvent["kind"][] = [];
    if (!pr.isDraft && Date.parse(pr.createdAt) >= since) kinds.push("opened");
    if (pr.mergedAt && Date.parse(pr.mergedAt) >= since) kinds.push("merged");
    return kinds.map((kind) => ({ key: `${pr.url}#${kind}`, kind, pr, repo, refs }));
  });
}

/** One line for the group, ≤100 字 in practice: `🔀 my-ios-app #1267 已合并：… （shared-bot）· SPB-0123 待验收`. */
export function renderPrEvent(event: PrEvent, statuses: Map<string, string>, nameOf: (user: GithubUser) => string | undefined = () => undefined): string {
  const title = event.pr.title.length > 50 ? `${event.pr.title.slice(0, 50)}…` : event.pr.title;
  const { id, login } = event.pr.author ?? {};
  const who = login ? `（${(id && nameOf({ id, login })) || login}）` : "";
  const refs = event.refs
    .slice(0, 3)
    .map((ref) => [ref, statuses.get(ref)].filter(Boolean).join(" "))
    .join("、");
  const verb = event.kind === "merged" ? "🔀" : "🆕";
  const action = event.kind === "merged" ? "已合并" : "提交了";
  return `${verb} ${event.repo} #${event.pr.number} ${action}：${title}${who}${refs ? ` · ${refs}` : ""}`;
}

export type FoundRecord = { ref: string; kind: WorkKind; record: RecordRef };

/** Who to tell that a merge is ready to verify: @ in the group, a DM each, names for whoever has no Sunny binding. */
export type Acceptance = { mention: bigint[]; unmapped: string[]; dms: { userId: bigint; text: string }[] };

/**
 * A merge means 「去验收」 for the record's PM / 设计 (requirements) or 提交人 (bugs), plus the
 * platform's 测试 from config. 飞书 people reach Sunny only through the People binding.
 */
export function acceptance(
  event: PrEvent,
  found: FoundRecord[],
  deps: { table: (kind: WorkKind) => TableConfig; sunnyOf: (larkOpenId: string) => Person | undefined; qa?: Config["secretary"]["qa"] },
): Acceptance {
  const byUser = new Map<string, string[]>();
  const unmapped = new Set<string>();
  const add = (uid: string, line: string) => {
    const lines = byUser.get(uid) ?? [];
    if (!lines.includes(line)) byUser.set(uid, [...lines, line]);
  };
  for (const { ref, kind, record } of found) {
    const line = `${ref} ${record.title.split("\n")[0]}${record.status ? `（${record.status}）` : ""}`;
    for (const field of deps.table(kind).verifierFields ?? []) {
      for (const user of record.people[field] ?? []) {
        const person = deps.sunnyOf(user.id);
        if (person) add(person.sunnyUid, line);
        else if (user.name) unmapped.add(user.name);
      }
    }
    const qa = record.platforms.flatMap((platform) => deps.qa?.[platform] ?? []);
    for (const uid of qa.length > 0 ? qa : (deps.qa?.default ?? [])) add(uid, line);
  }
  const head = `${event.repo} #${event.pr.number} 已合并：${event.pr.url}`;
  return {
    mention: [...byUser.keys()].map(BigInt),
    unmapped: [...unmapped],
    dms: [...byUser].map(([uid, lines]) => ({ userId: BigInt(uid), text: `${head}\n${lines.join("\n")}\n麻烦验收～` })),
  };
}

/** The group line plus who should verify; mentioned people get their `@name` from the IM server. */
export function renderAcceptance(line: string, verify: Acceptance): string {
  if (verify.mention.length === 0 && verify.unmapped.length === 0) return line;
  return `${line}\n请验收${verify.unmapped.length > 0 ? `：${verify.unmapped.join("、")}` : ""}`;
}

/** `gh` infers the repo from each directory; the same repo under two worktrees is read twice and deduped. */
export async function fetchPullRequests(
  cwds: string[],
  since: number,
  run: RunCmd = execRun,
): Promise<{ prs: PullRequest[]; ok: boolean }> {
  const sinceIso = new Date(since).toISOString().replace(/\.\d+Z$/, "Z");
  const byUrl = new Map<string, PullRequest>();
  let ok = true;
  for (const cwd of new Set(cwds)) {
    try {
      const args = ["pr", "list", "--state", "all", "--search", `updated:>=${sinceIso}`, "--limit", "50", "--json", fields];
      const { stdout } = await run("gh", args, 30_000, cwd);
      for (const pr of JSON.parse(stdout) as PullRequest[]) byUrl.set(pr.url, pr);
    } catch (error) {
      ok = false;
      log.warn("gh pr list failed", { cwd, error: String(error).slice(0, 200) });
    }
  }
  return { prs: [...byUrl.values()], ok };
}

type GithubDeps = {
  settings: Pick<WorkSettings, "current">;
  store: Store;
  base: Pick<LarkBase, "byPublicId" | "table">;
  /** Group used when `work.github.notifyGroup` is empty. */
  defaultGroup?: string;
  notify: (groupId: string, text: string, mention?: bigint[]) => Promise<void>;
  /** Merges also DM each verifier; without these two nobody is told to verify. */
  dm?: (userId: bigint, text: string) => Promise<void>;
  people?: { sunnyOf: (larkOpenId: string) => Person | undefined; byGithub?: (user: GithubUser) => Person | undefined };
  qa?: Config["secretary"]["qa"];
  run?: RunCmd;
};

/**
 * GitHub → IM: every `work.github.pollSec`, PRs opened or merged in any
 * workspace's repo become one line in the notify group and an event on each SPB/SPT they name.
 * Read-only: moving the Bitable status is team-tools' job (`make pr`, bitable_writeback).
 * The first poll only sets the cursor — history is never replayed into the group.
 */
export class GithubWatch {
  #deps: GithubDeps;
  #lastPollAt = 0;

  constructor(deps: GithubDeps) {
    this.#deps = deps;
  }

  /** Called every minute; polls when `pollSec` has passed. */
  async tick(now = Date.now()) {
    const github = this.#deps.settings.current().github;
    if (!github || now - this.#lastPollAt < github.pollSec * 1000) return;
    this.#lastPollAt = now;
    await this.poll(now).catch((error) => log.warn("github poll failed", { error: String(error) }));
  }

  /** Returns the lines it sent. */
  async poll(now = Date.now()): Promise<string[]> {
    const { store, settings, base } = this.#deps;
    const state = settings.current();
    const group = state.github?.notifyGroup || this.#deps.defaultGroup;
    const cursor = store.get("github.cursor");
    if (cursor === undefined || !group) {
      store.set("github.cursor", String(now));
      return [];
    }
    const since = Number(cursor) - overlapMs;
    const { prs, ok } = await fetchPullRequests(
      state.workspaces.map((workspace) => workspace.cwd),
      since,
      this.#deps.run,
    );
    // A failed read keeps the cursor, so the next poll covers the gap.
    if (ok) store.set("github.cursor", String(now));
    const sent: string[] = [];
    for (const event of prEvents(prs, since)) {
      if (!store.markGithubEvent(event.key, now)) continue;
      // In the order the PR names them, so the @ list and DMs read the same every time.
      const hits = await Promise.all(event.refs.slice(0, 3).map((ref) => base.byPublicId(ref).catch(() => undefined)));
      const found: FoundRecord[] = hits.flatMap((hit, index) => (hit ? [{ ref: event.refs[index]!, ...hit }] : []));
      const statuses = new Map(found.filter((hit) => hit.record.status).map((hit) => [hit.ref, hit.record.status]));
      const people = this.#deps.people;
      const line = renderPrEvent(event, statuses, (user) => people?.byGithub?.(user)?.name || undefined);
      const verify =
        event.kind === "merged" && people && this.#deps.dm
          ? acceptance(event, found, { table: (kind) => base.table(kind), sunnyOf: (id) => people.sunnyOf(id), qa: this.#deps.qa })
          : { mention: [], unmapped: [], dms: [] };
      const text = renderAcceptance(line, verify);
      await this.#deps.notify(group, text, verify.mention);
      for (const dm of verify.dms) {
        await this.#deps.dm!(dm.userId, dm.text).catch((error) => log.warn("verify dm failed", { userId: String(dm.userId), error: String(error) }));
      }
      sent.push(text);
      for (const ref of event.refs) {
        store.attachThreadEvent({
          threadId: ref,
          messageId: `gh:${event.pr.url}:${event.kind}`,
          chat: `group:${group}`,
          speakerId: "github",
          speakerName: "GitHub",
          text,
          at: now,
        });
      }
    }
    if (sent.length > 0) log.info("github events sent", { count: sent.length });
    return sent;
  }
}
