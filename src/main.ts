import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DsPet } from "./app.ts";
import { buildVersion } from "./brain/abilities.ts";
import OpenAI from "openai";
import { deepSeek, resolveApiKey } from "./brain/deepseek.ts";
import { deepSeekOcr } from "./brain/ocr.ts";
import { openAiVision } from "./brain/vision.ts";
import { loadPersona, loadSkill } from "./brain/prompt.ts";
import { accountConflict, configPath, dataDir, loadConfig } from "./config.ts";
import { logger, logToFiles } from "./log.ts";
import { systemUsers } from "./gate/classify.ts";
import { junk } from "./memory/hygiene.ts";
import { Store, type GithubUser } from "./memory/store.ts";
import { GithubWatch } from "./work/github.ts";
import { execRun } from "./work/agent.ts";
import { githubTool } from "./work/ghquery.ts";
import { WorkSettings } from "./work/settings.ts";
import { WorkPool } from "./work/worker.ts";
import { boardTool } from "./secretary/lookup.ts";
import { LarkBase } from "./secretary/bitable.ts";
import { Secretary } from "./secretary/secretary.ts";
import { Directory } from "./sunny/directory.ts";
import { Im, imCommand } from "./sunny/im.ts";
import { fromChannel, type ChannelParams } from "./sunny/inbound.ts";
import { Sender } from "./sunny/sender.ts";
import { loadStickers } from "./sunny/stickers.ts";
import { ThreadHandler } from "./thread/handler.ts";

const log = logger("main");
// From here on every line, the IM server's included, lands in ~/.ds-pet/logs/ds-pet-<day>.log.
logToFiles(join(dataDir, "logs"));

const config = loadConfig();
const staleAfterMs = config.sunny.staleAfterSec * 1000;
// Pushes before `pet` exists would predate its start and be ignored by the gate anyway.
let deliver: ((params: ChannelParams) => void) | undefined;
const im = await Im.start(imCommand(config), (params) => deliver?.(params));
const me = await im.call<{ id: string | number }>("get_me");
const uid = String(me.id);
const selfId = BigInt(uid);

const conflict = accountConflict(uid, config.owner.sunnyUserId);
if (conflict) {
  log.error(conflict);
  await im.close();
  process.exit(1);
}

const store = new Store(join(dataDir, "memory.db"));
// Capability claims and persona echoes written before memory/hygiene.ts existed.
const purged = store.purgeMemories(junk);
// What was learned from SunnyTeam's login notices before the gate ignored them.
for (const uid of systemUsers) store.forgetRecent(`dm:${uid}`, 0);
// The text goes to the log too: it is the only copy left.
if (purged.length > 0) log.info("junk memories purged", { count: purged.length, memories: purged.map((memory) => `#${memory.id} ${memory.reason} ${memory.content}`) });
// One authenticated client: chat completions, and the web tools that post beside them.
const deepseekClient = new OpenAI({ apiKey: resolveApiKey(config), baseURL: config.deepseek.baseURL });
const model = deepSeek(config, deepseekClient);
const sender = new Sender(im);
const directory = new Directory(im, config);
const base = new LarkBase(config.secretary);
// A missing key for a separate vision provider switches off reading screenshots, not the fish.
const vision = (() => {
  try {
    return openAiVision(config);
  } catch (error) {
    log.warn("vision off: no API key for it", { service: config.vision?.keychainService, error: String(error).split("\n")[0] });
    return undefined;
  }
})();
/** How the chat model uses the record tools; shipped with the code, not configured. */
const recordFlowPath = "skills/lark-records/SKILL.md";
const skill = config.secretary.skill ? loadSkill(config.secretary.skill) : undefined;
/** `gh api` as the owner: a login (or the owner, with no login) → its stable node_id. 404 = undefined; no gh = throws. */
const githubUser = async (login?: string): Promise<GithubUser | undefined> => {
  try {
    const { stdout } = await execRun("gh", ["api", login ? `users/${login}` : "user", "--jq", "{id: .node_id, login: .login}"], 15_000, process.cwd());
    return JSON.parse(stdout) as GithubUser;
  } catch (error) {
    if (/HTTP 404|Not Found/.test(String(error))) return undefined;
    throw error;
  }
};
const secretary = new Secretary({ config, store, model, base, sender, directory, vision, skill, selfId, githubUser });
const threads = new ThreadHandler({ store, base, sender, directory, secretary });
const persona = loadPersona(config.persona.path, config.persona.maxChars);
// Always built: `work.enabled` and the rest of the section are read live, so「work 开」needs no restart.
const settings = new WorkSettings(configPath());
const pool = new WorkPool({
  settings,
  store,
  base,
  say: (chat, text, replyTo) => pet.say(chat, text, replyTo),
  owner: { id: BigInt(config.owner.sunnyUserId), name: config.owner.displayName },
  selfId,
  plansDir: join(dataDir, "plans"),
  model,
});
/** `github_query` needs only an installed `gh`; it runs as the owner, whose login only fills the identity table. */
const hasGh = (() => {
  try {
    execFileSync("gh", ["--version"], { stdio: "ignore", timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
})();
// The owner's GitHub row in the identity table; `gh` is logged in as the owner.
if (hasGh) {
  githubUser()
    .catch((error) => void log.warn("gh api user failed", { error: String(error).slice(0, 200) }))
    .then((owner) => secretary.people.seedGithub(owner ?? undefined))
    .catch((error) => log.warn("github identity seed failed", { error: String(error).slice(0, 200) }));
}
const github = new GithubWatch({
  settings,
  store,
  base,
  defaultGroup: config.sunny.groups[0]?.id,
  notify: (groupId, text, mention) => pet.say({ kind: "group", groupId: BigInt(groupId) }, text, undefined, mention),
  dm: (userId, text) => pet.say({ kind: "dm", userId }, text),
  people: secretary.people,
  qa: config.secretary.qa,
});

// Synthesis moved into the IM server; these keys no longer choose the voice.
const staleVoiceKeys = (["engine", "timbre", "rate"] as const).filter((key) => config.voice?.[key] !== undefined);
if (staleVoiceKeys.length > 0) log.warn("voice.engine / timbre / rate 已无效：语音由 IM server 的 send_voice 合成，音色和语速在它那边配", { ignored: staleVoiceKeys });
const stickers = loadStickers(join(dataDir, "stickers.json"));
const pet = new DsPet({
  config,
  selfId,
  persona,
  store,
  model,
  sender,
  directory,
  secretary,
  threads,
  pool,
  github,
  react: (message, keyword) => sender.react(message.chat, message.id, keyword),
  stickers: { names: [...stickers.keys()], send: (chat, name, replyTo) => sender.sendSticker(chat, stickers.get(name)!, replyTo) },
  web: deepseekClient,
  board: (show) => boardTool(base, show),
  ...(hasGh ? { githubQuery: (show) => githubTool(() => settings.current().workspaces, execRun, show, secretary.people.githubLogins()) } : {}),
  ...(existsSync(recordFlowPath) ? { recordFlow: loadSkill(recordFlowPath) } : {}),
  // Reading pictures and documents is switched on with `vision`, like looking at them.
  ...(config.vision ? { ocr: deepSeekOcr(resolveApiKey(config), config.deepseek.baseURL) } : {}),
  ...(vision ? { vision } : {}),
  version: buildVersion(),
  configFile: configPath(),
});

deliver = (params) => {
  const inbound = fromChannel(params, Date.now(), staleAfterMs);
  if (!inbound) return log.debug("channel push not for the pet", { kind: params.meta?.kind, id: params.meta?.message_id });
  void pet.onMessage(inbound).catch((error) => log.error("inbound failed", { error: String(error) }));
};

const ticker = setInterval(() => void pet.tick(), 60_000);
let stopping = false;
function shutdown(signal: string) {
  log.info("shutting down", { signal });
  clearInterval(ticker);
  stopping = true;
  void im.close();
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

log.info("大肥鱼 online", {
  uid,
  groups: config.sunny.groups.map((group) => group.name),
  dryRun: config.secretary.dryRun,
  proactive: config.proactive.enabled,
  voice: config.voice?.replyWithVoice ? "im" : "off",
  work: settings.current().enabled ? settings.current().workspaces.map((workspace) => workspace.name) : "off",
  stickers: stickers.size,
  vision: config.vision?.model ?? "off",
});
await im.closed;
clearInterval(ticker);
store.close();
if (!stopping) {
  // The IM server died under us; launchd (KeepAlive) brings both back.
  log.error("IM server exited");
  process.exit(1);
}
log.info("bye");
