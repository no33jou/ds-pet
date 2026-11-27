import { loadConfig } from "../config.ts";
import { logger } from "../log.ts";
import { available, expand, poolOf, resolveAgents, runAgent, type AgentSpec } from "../work/agent.ts";

const log = logger("agent-cli");

/**
 * npm run agent -- --agent claude --tier scout --cwd ~/Desktop/my-ios-app "这个模块负责什么"
 *
 * Also doubles as the availability check: with no prompt it reports which backends are installed
 * and the read-only command line each tier expands to.
 */
function args(argv: string[]) {
  const parsed: { agent?: string; cwd?: string; tier?: string; prompt?: string } = {};
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--agent" && value) {
      parsed.agent = value;
      index += 1;
    } else if (flag === "--tier" && value) {
      parsed.tier = value;
      index += 1;
    } else if (flag === "--cwd" && value) {
      parsed.cwd = value;
      index += 1;
    } else if (!flag?.startsWith("--")) {
      rest.push(flag!);
    }
  }
  if (rest.length > 0) parsed.prompt = rest.join(" ");
  return parsed;
}

const config = loadConfig();
const options = args(process.argv.slice(2));

function specs(): AgentSpec[] {
  return resolveAgents(config.work?.agents);
}

if (!options.prompt) {
  for (const spec of specs()) {
    const installed = await available(spec);
    console.log(`${installed ? "✅" : "❌"} ${spec.name.padEnd(8)} ${spec.cmd}${installed ? "" : "（没装）"} · 额度池 ${poolOf(spec)}`);
    for (const tier of Object.keys(spec.tiers ?? { "": [] })) {
      console.log(`     ${(tier || "默认").padEnd(6)} ${[spec.cmd, ...expand(spec, "<任务>", tier ? { tier } : {})].join(" ")}`);
    }
  }
  console.log("\n用法：npm run agent -- --agent claude [--tier scout] --cwd <目录> \"要问的\"");
  process.exit(0);
}

const wanted = options.agent ?? config.work?.default ?? "claude";
const spec = specs().find((candidate) => candidate.name === wanted);
if (!spec) {
  console.error(`没有叫 ${wanted} 的 agent。可用的：${specs().map((candidate) => candidate.name).join(", ")}`);
  process.exit(1);
}
if (!(await available(spec))) {
  console.error(`${spec.cmd} 没装；先安装，或者换一个 --agent`);
  process.exit(1);
}

const cwd = options.cwd ?? process.cwd();
log.info("running", { agent: spec.name, cwd });
const result = await runAgent(spec, options.prompt, cwd, undefined, options.tier ? { tier: options.tier } : {});
if (!result.ok) {
  console.error(`\n失败（${result.seconds}s）：${result.output}`);
  process.exit(1);
}
console.log(`\n${result.output}`);
