import assert from "node:assert/strict";
import { test } from "node:test";
import { firstRecordId, LarkBase, parseMatrix } from "../src/secretary/bitable.ts";
import { testConfig } from "./helpers.ts";

// Shape captured from `lark-cli base +record-search --format json` against the Sunny Base.
const searchOutput = JSON.stringify({
  ok: true,
  identity: "user",
  data: {
    data: [
      ["SPB-0005", "加闪退报告", ["验收通过"]],
      ["SPB-0312", "剪辑后的视频 上传或在app 打开会闪退", ["待验收"]],
    ],
    fields: ["ID", "Bug 描述", "状态"],
    record_id_list: ["recefz5gbS", "reczz28KqR15Ju0q"],
  },
});

test("parseMatrix maps rows by field name", () => {
  const records = parseMatrix(searchOutput, testConfig().secretary.base.bug);
  assert.deepEqual(records[1], {
    recordId: "reczz28KqR15Ju0q",
    publicId: "SPB-0312",
    title: "剪辑后的视频 上传或在app 打开会闪退",
    status: "待验收",
    detail: "",
    priority: "",
    platforms: [],
    people: {},
  });
});

test("parseMatrix maps platform labels back to platforms", () => {
  const table = testConfig().secretary.base.todo;
  const output = JSON.stringify({
    data: { data: [["SPT-0042", "深色模式", ["开发中"], ["iOS", "MacOS", "Mystery"]]], fields: ["ID", "需求名称", "状态", "平台"], record_id_list: ["rec42"] },
  });
  assert.deepEqual(parseMatrix(output, table)[0]?.platforms, ["ios", "mac"], "MacOS is the todo table's word for mac; unknown labels drop");
});

test("firstRecordId finds the created record", () => {
  assert.equal(firstRecordId('{"data":{"records":[{"record_id":"recAbC12345"}]}}'), "recAbC12345");
  assert.equal(firstRecordId('{"data":{}}'), undefined);
});

test("dry-run writes only ever pass --dry-run", async () => {
  const calls: string[][] = [];
  const base = new LarkBase(testConfig().secretary, async (args) => {
    calls.push(args);
    return "{}";
  });
  const created = await base.create("bug", { "Bug 描述": "x" });
  await base.update("bug", "recX", { "Bug 描述": "y" });
  await base.uploadAttachment("bug", "recX", "截图或视频", "/tmp/x.png");
  assert.equal(created.publicId, "SPB-DRY");
  assert.equal(calls.length, 3);
  for (const args of calls) assert.ok(args.includes("--dry-run"), args.join(" "));
});

test("create reads back the auto-number id when live", async () => {
  const config = testConfig().secretary;
  config.dryRun = false;
  const calls: string[][] = [];
  const base = new LarkBase(config, async (args) => {
    calls.push(args);
    return args[1] === "+record-batch-create" ? '{"data":{"record_id_list":["recNew123456"]}}' : searchOutput.replace("recefz5gbS", "recNew123456");
  });
  const created = await base.create("bug", { "Bug 描述": "x" });
  assert.equal(created.recordId, "recNew123456");
  assert.equal(created.publicId, "SPB-0005");
  assert.equal(calls[1]![1], "+record-get");
});

test("byPublicId filters the ID column by number", async () => {
  let filter = "";
  const base = new LarkBase(testConfig().secretary, async (args) => {
    filter = args[args.indexOf("--filter-json") + 1]!;
    return searchOutput;
  });
  const found = await base.byPublicId("SPB-0312");
  assert.deepEqual(JSON.parse(filter).conditions, [["ID", "==", 312]]);
  assert.equal(found?.kind, "bug");
  assert.equal(await base.byPublicId("nope"), undefined);
});

test("user fields come back as 飞书 ids and names, for verifiers and assignees", () => {
  const table = testConfig().secretary.base.todo;
  const output = JSON.stringify({
    data: {
      fields: ["ID", "需求名称", "状态", "PM", "设计", "开发"],
      data: [["SPT-0034", "导出", ["验收中"], [{ id: "ou_pm", name: "Carol " }], null, [{ id: "ou_dev", name: "Frank" }]]],
      record_id_list: ["rec34"],
    },
  });
  assert.deepEqual(parseMatrix(output, table)[0]?.people, {
    开发: [{ id: "ou_dev", name: "Frank" }],
    PM: [{ id: "ou_pm", name: "Carol" }],
    设计: [],
  });
});
