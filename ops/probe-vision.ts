/**
 * Does the configured vision model read a screenshot? Sends the one image you name to the
 * vision endpoint and prints the description. Touches nothing else.
 *
 * usage: node ops/probe-vision.ts <image.png|jpg> [--model deepseek-v4-flash-vision-exp]
 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { openAiVision } from "../src/brain/vision.ts";
import { loadConfig } from "../src/config.ts";

const path = process.argv[2];
if (!path) throw new Error("usage: node ops/probe-vision.ts <image> [--model name]");
const config = loadConfig();
const modelArg = process.argv.indexOf("--model");
if (modelArg > 0) config.vision = { ...config.vision, model: process.argv[modelArg + 1]! };
const vision = openAiVision(config);
if (!vision) throw new Error("config 里没有 vision.model，或用 --model 指定");
const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[extname(path).toLowerCase()] ?? "image/png";
const started = Date.now();
console.log(await vision.describe(readFileSync(path), mime));
console.log(`\n${config.vision?.model} · ${((Date.now() - started) / 1000).toFixed(1)}s`);
