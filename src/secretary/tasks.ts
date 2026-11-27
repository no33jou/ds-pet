import type { Config } from "../config.ts";
import type { LarkBase, RecordRef } from "./bitable.ts";

/**
 * 「我的任务」: both boards, filtered to one person and to states that still need attention.
 * Ordering is by status, because "what am I doing" beats "what changed recently".
 */
const statusOrder = ["开发中", "设计中", "设计已完成", "待启动", "待讨论", "验收中", "未解决", "修复中", "验收不通过❌"];

export type MyTasks = {
  todo: RecordRef[];
  bug: RecordRef[];
  /** Submitted and waiting for someone else's acceptance — worth a count, not a todo list. */
  waiting: number;
};

/**
 * 验收中: still ours on paper, but the ball is in the reviewer's court. Only real option values
 * here — the server answers `not_found` if a filter names a select option that does not exist.
 */
const waitingStates = ["验收中"];

/** Groups by status, in the order a person actually thinks about them. */
export function byStatus(records: RecordRef[]): [string, RecordRef[]][] {
  const groups = new Map<string, RecordRef[]>();
  for (const record of records) {
    const status = record.status || "未填状态";
    groups.set(status, [...(groups.get(status) ?? []), record]);
  }
  return [...groups.entries()].sort(([a], [b]) => {
    const [left, right] = [statusOrder.indexOf(a), statusOrder.indexOf(b)];
    return (left < 0 ? statusOrder.length : left) - (right < 0 ? statusOrder.length : right);
  });
}

/** One person's open work, read from both Bitable tables. */
export async function myTasks(
  base: LarkBase,
  config: Config,
  openId?: string,
): Promise<MyTasks | undefined> {
  const who = openId ? { openId } : await base.whoAmI();
  if (!who) return undefined;
  const [todo, bug, waiting] = await Promise.all([
    base.assignedTo("todo", who.openId),
    base.assignedTo("bug", who.openId),
    // A count is a nicety: a rejected filter must not take the whole answer down.
    base.assignedTo("todo", who.openId, { states: waitingStates }).catch(() => []),
  ]);
  return { todo, bug, waiting: waiting.length };
}

const line = (record: RecordRef) =>
  `${record.publicId} ${record.priority ? `[${record.priority}] ` : ""}${record.title.split("\n")[0]}`.trim();

/** Plain-text digest: what the fish replies with, and what `npm run tasks` prints. */
export function renderTasks(tasks: MyTasks): string {
  const sections: string[] = [];
  for (const [label, records] of [
    ["需求", tasks.todo],
    ["Bug", tasks.bug],
  ] as const) {
    if (records.length === 0) continue;
    const parts = byStatus(records).map(([status, group]) => {
      const items = group.map((record) => `  · ${line(record)}`).join("\n");
      return `${status}（${group.length}）\n${items}`;
    });
    sections.push(`【${label} · ${records.length} 条】\n${parts.join("\n")}`);
  }
  if (sections.length === 0) return "手上没有未完成的任务。";
  const waiting = tasks.waiting > 0 ? `\n\n（另有 ${tasks.waiting} 条需求在等验收，球在别人那边）` : "";
  return `现在手上有这些没做完的：\n\n${sections.join("\n\n")}${waiting}`;
}
