/**
 * Registers a folder of stickers as the fish's (one Sunny sticker per file, named after the file)
 * through the IM server's `create_sticker`, and records them in ~/.ds-pet/stickers.json, which the bot
 * reads at startup. Names already in the file are skipped, so re-running only adds new ones.
 * A PNG is a static sticker. An MP4 is an animated one (`ops/stickers/` makes them) and needs a
 * PNG of the same name beside it: its poster frame, which gives the pixel size and the thumbnail.
 * Sizes follow the Sunny iOS client: image ≤256KB, thumbnail ≤128KB, shrunk 64px at a time; MP4 ≤5MB.
 *
 * The IM server may allow one client per account (it does for Sunny): stop the bot first, start it again afterwards.
 *
 * usage: node ops/import-stickers.ts <dir> [--dry-run]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { dataDir, loadConfig } from "../src/config.ts";
import { Im, imCommand } from "../src/sunny/im.ts";

const dir = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (!dir) throw new Error("usage: node ops/import-stickers.ts <dir> [--dry-run]");

const scratch = mkdtempSync(join(tmpdir(), "ds-pet-stickers-"));

type Fitted = { body: Buffer; width: number; height: number };

function sizeOf(path: string): { width: number; height: number } {
  const info = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", path], { encoding: "utf8" });
  const px = (key: string) => Number(new RegExp(`${key}: (\\d+)`).exec(info)?.[1]);
  return { width: px("pixelWidth"), height: px("pixelHeight") };
}

/** The largest PNG (from `start` px down, 64 at a time) that fits in `maxBytes`. */
function fit(source: string, start: number, maxBytes: number): Fitted {
  for (let side = start; side >= 128; side -= 64) {
    const out = join(scratch, `${side}.png`);
    execFileSync("sips", ["-Z", String(side), source, "--out", out], { stdio: "ignore" });
    const body = readFileSync(out);
    if (body.byteLength > maxBytes) continue;
    return { body, ...sizeOf(out) };
  }
  throw new Error(`${source} does not fit in ${maxBytes} bytes even at 128px`);
}

const manifestPath = join(dataDir, "stickers.json");
const manifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, object>) : {};
const all = readdirSync(dir);
const movies = all.filter((file) => extname(file).toLowerCase() === ".mp4");
// A PNG beside an MP4 of the same name is that sticker's poster, not a sticker of its own.
const posters = new Set(movies.map((file) => `${basename(file, extname(file))}.png`));
const files = [...movies, ...all.filter((file) => extname(file).toLowerCase() === ".png" && !posters.has(file))].sort();
const maxMovieBytes = 5 * 1024 * 1024;
const im = dryRun ? undefined : await Im.start(imCommand(loadConfig()), () => {});

try {
  for (const file of files) {
    const name = basename(file, extname(file));
    if (manifest[name]) {
      console.log(`= ${name} already registered`);
      continue;
    }
    const animated = extname(file).toLowerCase() === ".mp4";
    const picture = join(dir, animated ? `${name}.png` : file);
    if (!existsSync(picture)) throw new Error(`${file} needs its poster frame ${name}.png beside it`);
    const thumbnail = fit(picture, 256, 128 * 1024);
    // The poster is a frame of the movie, unscaled: its pixel size is the movie's.
    const image = animated ? { ...sizeOf(picture), body: readFileSync(join(dir, file)) } : fit(picture, 512, 256 * 1024);
    if (animated && image.body.byteLength > maxMovieBytes) throw new Error(`${file} is over 5MB`);
    console.log(`+ ${name}${animated ? " (动图)" : ""} ${image.width}x${image.height} ${(image.body.byteLength / 1024) | 0}KB, thumb ${(thumbnail.body.byteLength / 1024) | 0}KB`);
    if (!im) continue;
    const { sticker } = await im.call<{ sticker: { id: string } }>("create_sticker", {
      name,
      image_base64: image.body.toString("base64"),
      width: image.width,
      height: image.height,
      thumbnail_base64: thumbnail.body.toString("base64"),
    });
    manifest[name] = sticker;
    // Written after each one: a failure halfway keeps what already went up.
    writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(`${manifestPath}.tmp`, manifestPath);
    console.log(`  → ${sticker.id}`);
  }
} finally {
  await im?.close();
}
console.log(`${Object.keys(manifest).length} stickers in ${manifestPath}`);
