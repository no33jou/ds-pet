import assert from "node:assert/strict";
import { test } from "node:test";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { boardTool } from "../src/secretary/lookup.ts";
import { ticketGroups, sharesTicket } from "../src/secretary/requirements.ts";
import { testConfig } from "./helpers.ts";

const matrix = JSON.stringify({
  data: {
    data: [
      ["SPB-0098", "切标签页闪退\n复现：点两下", ["未解决"], ["iOS", "Mac"], "P0", [{ id: "ou_z", name: "Bob" }]],
      ["SPB-0100", "发图失败", ["修复中"], ["Android"], "P1", [{ id: "ou_l", name: "小李" }]],
    ],
    fields: ["ID", "Bug 描述", "状态", "终端", "优先级", "指派人"],
    record_id_list: ["rec98", "rec100"],
  },
});

function harness() {
  const calls: string[][] = [];
  const run: LarkRunner = async (args) => (calls.push(args), matrix);
  const config = testConfig();
  config.secretary.dryRun = false;
  const { tool } = boardTool(new LarkBase(config.secretary, run));
  return { calls, ask: (args: object) => tool.run(JSON.stringify(args)) };
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

test("iOS and Mac share a record; every other platform has its own", () => {
  assert.deepEqual(ticketGroups(["ios", "android", "mac", "backend"]), [["ios", "mac"], ["android"], ["backend"]]);
  assert.deepEqual(ticketGroups([]), [[]], "no platform named is still one record");
  assert.equal(sharesTicket(["mac"], ["ios"]), true);
  assert.equal(sharesTicket(["android"], ["ios", "mac"]), false);
  assert.equal(sharesTicket([], ["android"]), true, "an unknown platform might be the same record");
});

test("lark_query lists open records, filtered on the server by platform and status", async () => {
  const { calls, ask } = harness();
  const answer = await ask({ table: "bug", platform: "android" });
  assert.equal(calls[0]![1], "+record-list");
  assert.deepEqual(JSON.parse(flag(calls[0]!, "--filter-json")!).conditions, [
    ["状态", "intersects", ["未解决", "修复中", "验收不通过❌"]],
    ["终端", "intersects", ["Android"]],
  ]);
  assert.match(answer, /Bug表 共 2 条/);
  assert.match(answer, /SPB-0098 \[P0\] 未解决 · iOS\/Mac · Bob：切标签页闪退/);
});

test("a keyword searches; an assignee narrows; a platform the table lacks finds nothing without asking the server", async () => {
  const { calls, ask } = harness();
  const answer = await ask({ table: "bug", keyword: "闪退", assignee: "bob", state: "all" });
  assert.equal(calls[0]![1], "+record-search");
  assert.equal(flag(calls[0]!, "--keyword"), "闪退");
  assert.equal(calls[0]!.includes("--filter-json"), false, "all = no status filter");
  assert.match(answer, /共 1 条/);
  assert.doesNotMatch(answer, /SPB-0100/);
  assert.match(await ask({ table: "bug", platform: "backend" }), /没有符合的记录/);
  assert.equal(calls.length, 1);
});

test("an id shows one record whole; a failure is an answer, not an exception; nothing here can write", async () => {
  const { calls, ask } = harness();
  const answer = await ask({ id: "spb-98" });
  assert.match(answer, /SPB-0098 Bug：切标签页闪退\n状态：未解决 · 优先级：P0 · 端：iOS\/Mac\n指派人：Bob\n复现：点两下/);
  assert.match(await ask({}), /table = bug 或 todo/);
  assert.ok(calls.every((args) => ["+record-list", "+record-search"].includes(args[1]!)));
  const failing = boardTool(new LarkBase(testConfig().secretary, async () => { throw new Error("no auth"); }));
  assert.match(await failing.tool.run('{"table":"todo"}'), /查询失败：no auth/);
});
