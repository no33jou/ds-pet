import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../config.ts";
import { logger } from "../log.ts";

const log = logger("tts-setup");

/**
 * Installs `edge-tts` into its own venv under the data dir, so the service finds it without
 * touching the system Python or PATH. Re-running only upgrades the package.
 */
const venv = join(dataDir, "venv");
const bin = join(venv, "bin", "edge-tts");
const python = join(venv, "bin", "python");

if (!existsSync(python)) {
  log.info("creating venv", { venv });
  mkdirSync(dataDir, { recursive: true });
  execFileSync("python3", ["-m", "venv", venv], { stdio: "inherit" });
}

log.info("installing edge-tts", { python });
execFileSync(python, ["-m", "pip", "install", "--quiet", "--upgrade", "edge-tts"], { stdio: "inherit" });

const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
log.info("ready", { bin, version });
console.log(`\n✅ edge-tts 就绪：${bin}（${version}）\nIM server 合成语音时可以用它（音色用 Edge 短名，例如 zh-CN-XiaoxiaoNeural，在 IM server 那边配）。`);
