import { loadConfig } from "../config.ts";
import { logger } from "../log.ts";
import { LarkBase } from "../secretary/bitable.ts";
import { myTasks, renderTasks } from "../secretary/tasks.ts";

const log = logger("tasks-cli");

/** `npm run tasks` — the board's answer to 「我有哪些任务」, straight to the terminal. */
const config = loadConfig();
const base = new LarkBase(config.secretary);
const who = await base.whoAmI();
if (!who) {
  console.error("lark-cli 没登录，先 `lark-cli auth login`");
  process.exit(1);
}
const tasks = await myTasks(base, config, who.openId);
if (!tasks) {
  console.error("读不到任务：lark-cli auth status 没有返回 openId");
  process.exit(1);
}
log.info("tasks", { who: who.name, todo: tasks.todo.length, bug: tasks.bug.length });
console.log(`${who.name} 的任务\n`);
console.log(renderTasks(tasks));
