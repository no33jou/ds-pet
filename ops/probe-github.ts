/**
 * Dry run of the GitHub → IM notifications: reads PRs from every configured workspace and
 * prints the lines the group would get and who would be told to verify. Sends nothing, writes
 * nothing (memory.db is opened only to read the people bindings).
 *
 * usage: node ops/probe-github.ts [--since 1d|6h|30m]
 */
import { join } from "node:path";
import { configPath, dataDir, loadConfig } from "../src/config.ts";
import { Store } from "../src/memory/store.ts";
import { LarkBase } from "../src/secretary/bitable.ts";
import { acceptance, fetchPullRequests, prEvents, renderAcceptance, renderPrEvent, type FoundRecord } from "../src/work/github.ts";
import { WorkSettings } from "../src/work/settings.ts";

const sinceArg = process.argv[process.argv.indexOf("--since") + 1] ?? "1d";
const unit = { d: 86_400_000, h: 3_600_000, m: 60_000 } as const;
const match = /^(\d+)([dhm])$/.exec(sinceArg);
if (!match) throw new Error("--since 写成 1d / 6h / 30m");
const since = Date.now() - Number(match[1]) * unit[match[2] as keyof typeof unit];

const config = loadConfig();
const state = new WorkSettings(configPath()).current();
const base = new LarkBase(config.secretary);
const cwds = state.workspaces.map((workspace) => workspace.cwd);
console.log(`工作区：${cwds.join(", ")}\n从 ${new Date(since).toLocaleString("zh-CN", { hour12: false })} 起\n`);

const { prs, ok } = await fetchPullRequests(cwds, since);
const events = prEvents(prs, since);
const store = new Store(join(dataDir, "memory.db"));
for (const event of events) {
  const hits = await Promise.all(event.refs.slice(0, 3).map((ref) => base.byPublicId(ref).catch(() => undefined)));
  const found: FoundRecord[] = hits.flatMap((hit, index) => (hit ? [{ ref: event.refs[index]!, ...hit }] : []));
  const statuses = new Map(found.filter((hit) => hit.record.status).map((hit) => [hit.ref, hit.record.status]));
  const line = renderPrEvent(event, statuses);
  if (event.kind !== "merged") {
    console.log(line);
    continue;
  }
  const verify = acceptance(event, found, {
    table: (kind) => base.table(kind),
    sunnyOf: (id) => store.personByLark(id),
    qa: config.secretary.qa,
  });
  const names = verify.mention.map((uid) => store.personBySunny(uid.toString())?.name || uid.toString());
  console.log(`${renderAcceptance(line, verify)}${names.length > 0 ? `\n  @ ${names.join(" @")}` : ""}`);
  for (const dm of verify.dms) console.log(`  私信 ${store.personBySunny(dm.userId.toString())?.name || dm.userId}：${dm.text.replaceAll("\n", " / ")}`);
}
store.close();
console.log(`\n${prs.length} 个 PR 有更新，${events.length} 条会发${ok ? "" : "（有工作区读失败，见上面的 WARN）"}`);
console.log(state.github ? `通知群：${state.github.notifyGroup || config.sunny.groups[0]?.name}` : "work.github 没配：现在不会发");
