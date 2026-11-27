import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/memory/store.ts";
import { LarkBase, type LarkRunner } from "../src/secretary/bitable.ts";
import { People } from "../src/secretary/people.ts";
import { testConfig } from "./helpers.ts";

function harness(options: { users?: Record<string, { open_id: string; localized_name: string; department?: string }[]>; fail?: string; names?: Record<string, string> }) {
  const store = new Store(":memory:");
  const said: string[] = [];
  const lark: string[][] = [];
  const run: LarkRunner = async (args) => {
    lark.push(args);
    if (options.fail) return JSON.stringify({ ok: false, error: { message: options.fail } });
    const query = args[args.indexOf("--query") + 1]!;
    return JSON.stringify({ ok: true, data: { users: options.users?.[query] ?? [] } });
  };
  const userName = async (id: bigint) => options.names?.[id.toString()] ?? `鱼片${id.toString().slice(-4)}`;
  const directory = { userName, userNames: async (ids: bigint[]) => new Map(await Promise.all(ids.map(async (id) => [id.toString(), await userName(id)] as const))) };
  const people = new People({
    store,
    base: new LarkBase(testConfig().secretary, run),
    directory,
    say: async (text) => void said.push(text),
    larkUserMap: { "300": "ou_config" },
  });
  return { people, store, said, lark };
}

test("a unique same-name hit binds both ways, and the owner is told; the search is read-only and tenant-only", async () => {
  const { people, lark, said } = harness({ names: { "200": "张三" }, users: { 张三: [{ open_id: "ou_zs", localized_name: "张三" }] } });
  await people.learn(200n);
  assert.equal(people.larkOf("200"), "ou_zs");
  assert.equal(people.sunnyOf("ou_zs")?.sunnyUid, "200");
  assert.deepEqual(lark[0]!.slice(0, 2), ["contact", "+search-user"]);
  assert.ok(lark[0]!.includes("--exclude-external-users"));
  await people.learn(200n);
  assert.equal(lark.length, 1, "a known person is not searched again");
  assert.deepEqual(said, ["已自动绑定：Sunny 张三（200）= 飞书 张三。不对就回「解绑 200」。"], "a copied name would bind too, so the owner sees it");
});

test("two 张三 go to the owner, and 「绑定 <uid> <序号>」 picks one", async () => {
  const { people, said } = harness({
    names: { "200": "张三" },
    users: {
      张三: [
        { open_id: "ou_a", localized_name: "张三", department: "iOS" },
        { open_id: "ou_b", localized_name: "张三", department: "测试" },
      ],
    },
  });
  await people.learn(200n);
  assert.equal(people.larkOf("200"), undefined);
  assert.match(said[0]!, /2\. 张三（测试）/);
  assert.match((await people.handleOwnerDm("绑定 200 2"))!, /已绑定/);
  assert.equal(people.larkOf("200"), "ou_b");
});

test("no hit is cached as a miss; a fallback name is never searched", async () => {
  const { people, lark } = harness({ names: { "200": "没人叫这个" } });
  await people.learn(200n);
  await people.learn(200n);
  assert.equal(lark.length, 1);
  await people.learn(201n);
  assert.equal(lark.length, 1, "鱼片0201 is not a real name");
});

test("a missing scope is told to the owner once and stops further searches", async () => {
  const { people, said, lark } = harness({ names: { "200": "张三", "201": "李四" }, fail: "missing required scope(s): contact:user:search" });
  await people.learn(200n);
  await people.learn(201n);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /contact:user:search/);
  assert.equal(lark.length, 1);
});

test("config larkUserMap seeds the mapping; 解绑 and 谁是谁 work", async () => {
  const { people } = harness({});
  assert.equal(people.larkOf("300"), "ou_config");
  assert.match((await people.handleOwnerDm("谁是谁"))!, /Sunny 300\n  飞书 ou_config（配置）/);
  assert.equal(await people.handleOwnerDm("解绑 300"), "已解绑 300");
  assert.equal(people.larkOf("300"), undefined);
  assert.equal(await people.handleOwnerDm("今天记了什么"), undefined);
});

test("a typed name resolves to a bound person by Sunny name, else a 飞书 hit; unsure is undefined", async () => {
  const { people, store } = harness({
    users: { Dana: [{ open_id: "ou_gm", localized_name: "Dana " }], 小王: [{ open_id: "ou_w1", localized_name: "小王" }, { open_id: "ou_w2", localized_name: "小王" }] },
  });
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_bob", name: "Bob", source: "auto" });
  assert.equal(await people.resolve("bob"), "ou_bob", "case-insensitive, no search");
  assert.equal(await people.resolve("Dana"), "ou_gm", "飞书 names are trimmed");
  assert.equal(await people.resolve("小王"), undefined, "two 小王: never guessed");
  assert.equal(await people.resolve("nobody"), undefined);
});

test("identity table: GitHub is keyed by id, survives renames and a 飞书 rebind; 「谁是谁」 shows all three by id", async () => {
  const store = new Store(":memory:");
  store.bindPerson({ sunnyUid: "10001", larkOpenId: "ou_me", name: "Alex", source: "auto" });
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_bob", name: "Bob", source: "auto" });
  const gh: Record<string, string> = { "bob-x": "U_bob", "bob-y": "U_bob2" };
  const people = new People({
    store,
    base: new LarkBase(testConfig().secretary, async () => JSON.stringify({ ok: true, data: { users: [] } })),
    directory: { userName: async () => "x", userNames: async () => new Map([["30003", "Bob 改名了"]]) },
    say: async () => {},
    githubUserMap: { "30003": "bob-x", "999": "bob-y", "10001": "nobody" },
    githubUser: async (login) => (gh[login] ? { id: gh[login]!, login } : undefined),
    ownerUid: "10001",
  });
  await people.seedGithub({ id: "U_me", login: "alex-gh" });
  await people.seedGithub({ id: "U_other", login: "someone-else" });
  assert.equal(people.byGithub({ id: "U_me", login: "alex-gh" })?.sunnyUid, "10001", "the owner's own, once; later ones don't override");
  assert.equal(people.byGithub({ id: "U_bob", login: "bob-renamed" })?.sunnyUid, "30003", "a renamed login still matches by id");
  assert.equal(store.personBySunny("30003")?.github?.login, "bob-renamed", "and the cached login follows the rename");
  assert.equal(people.byGithub({ id: "U_x", login: "bob-renamed" }), undefined, "a login alone never matches");
  store.bindPerson({ sunnyUid: "30003", larkOpenId: "ou_bob2", name: "Bob", source: "owner" });
  assert.equal(store.personBySunny("30003")?.github?.id, "U_bob", "rebinding 飞书 keeps GitHub");
  assert.deepEqual(people.githubLogins(), [
    { name: "Alex", login: "alex-gh", owner: true },
    { name: "Bob", login: "bob-renamed", owner: false },
  ]);
  const table = (await people.handleOwnerDm("谁是谁"))!;
  assert.match(table, /^Alex（你）\n  Sunny 10001\n  飞书 ou_me（自动）\n  GitHub alex-gh（U_me）/);
  assert.match(table, /Bob 改名了\n  Sunny 30003\n  飞书 ou_bob2（手动）\n  GitHub bob-renamed（U_bob）/, "the Sunny name is refreshed when shown");
  assert.equal(await people.handleOwnerDm("解绑 30003 github"), "已解绑 30003 的 GitHub");
  assert.equal(people.byGithub({ id: "U_bob", login: "" }), undefined);
  assert.equal(await people.handleOwnerDm("绑定 30003 GitHub @bob-y"), "已绑定：Bob 改名了 = GitHub bob-y（U_bob2）");
  assert.equal(await people.handleOwnerDm("绑定 30003 github ghost"), "GitHub 上没有 ghost");
  assert.match((await people.handleOwnerDm("绑定 777 github bob-x"))!, /还没绑飞书/);
  assert.equal(people.larkOf("30003"), "ou_bob2", "GitHub commands leave 飞书 alone");
});
