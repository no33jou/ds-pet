import assert from "node:assert/strict";
import { test } from "node:test";
import { byStatus, myTasks, renderTasks, type MyTasks } from "../src/secretary/tasks.ts";
import type { RecordRef } from "../src/secretary/bitable.ts";

const record = (publicId: string, status: string, title: string, priority = "P1"): RecordRef => ({
  recordId: `rec_${publicId}`,
  publicId,
  title,
  status,
  detail: "",
  priority,
  platforms: [],
  people: {},
});

test("statuses are ordered the way a person reads them, not alphabetically", () => {
  const grouped = byStatus([
    record("SPB-0002", "未解决", "b"),
    record("SPT-0001", "开发中", "a"),
    record("SPB-0001", "验收不通过❌", "c"),
  ]);
  assert.deepEqual(
    grouped.map(([status]) => status),
    ["开发中", "未解决", "验收不通过❌"],
  );
});

test("an unknown status still shows up, at the end", () => {
  const grouped = byStatus([record("SPT-0001", "某个新状态", "x"), record("SPT-0002", "开发中", "y")]);
  assert.deepEqual(
    grouped.map(([status]) => status),
    ["开发中", "某个新状态"],
  );
});

test("the digest groups by board and by status, with a priority prefix", () => {
  const tasks: MyTasks = {
    todo: [record("SPT-0145", "开发中", "大群优化", "P0"), record("SPT-0031", "待讨论", "复制群")],
    bug: [record("SPB-0302", "未解决", "开关文字截断")],
    waiting: 17,
  };
  const text = renderTasks(tasks);
  assert.match(text, /【需求 · 2 条】/);
  assert.match(text, /开发中（1）\n  · SPT-0145 \[P0\] 大群优化/);
  assert.match(text, /【Bug · 1 条】/);
  assert.match(text, /另有 17 条需求在等验收/);
});

test("an empty board says so instead of printing headings", () => {
  assert.equal(renderTasks({ todo: [], bug: [], waiting: 0 }), "手上没有未完成的任务。");
});

test("only the first line of a multi-line title reaches the digest", () => {
  const text = renderTasks({
    todo: [record("SPT-0175", "开发中", "首页排序\n1. 有新内容时置顶")],
    bug: [],
    waiting: 0,
  });
  assert.match(text, /SPT-0175 \[P1\] 首页排序$/m);
  assert.equal(text.includes("有未读时置顶"), false);
});

test("myTasks reads both boards for one person and counts what waits on others", async () => {
  const calls: { kind: string; states: string[] }[] = [];
  const base = {
    whoAmI: async () => ({ openId: "ou_alex", name: "Alex" }),
    assignedTo: async (kind: string, openId: string, options: { states?: string[] } = {}) => {
      calls.push({ kind, states: options.states ?? ["active"] });
      assert.equal(openId, "ou_alex");
      if (kind === "todo" && options.states) return [record("SPT-0009", "验收中", "等验收")];
      return kind === "todo" ? [record("SPT-0001", "开发中", "做着的")] : [record("SPB-0001", "未解决", "修着的")];
    },
  };
  const config = { secretary: { submitter: "" } } as never;
  const tasks = await myTasks(base as never, config, "ou_alex");
  assert.ok(tasks);
  assert.equal(tasks.todo.length, 1);
  assert.equal(tasks.bug.length, 1);
  assert.equal(tasks.waiting, 1);
  assert.deepEqual(calls.map((call) => call.kind), ["todo", "bug", "todo"]);
});
