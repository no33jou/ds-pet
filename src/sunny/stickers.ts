import { readFileSync } from "node:fs";

/**
 * `[[sticker:收到]]` asks for one of the fish's own stickers (a picture message, unlike a
 * reaction, which sits on someone else's message). Returns the name and the reply without the tag.
 */
export function parseSticker(reply: string): { name?: string; text: string } {
  const match = /\[\[sticker[:：]\s*([^\]\s]+)\s*\]\]/.exec(reply);
  if (!match) return { text: reply.trim() };
  return { name: match[1]!, text: reply.replace(match[0], "").trim() };
}

/**
 * name → sticker as the IM server's `create_sticker` returned it (`ops/import-stickers.ts` writes the
 * file). The pet owns this library; the IM server only uploads and sends. No file means no stickers.
 */
export function loadStickers(path: string): Map<string, object> {
  let raw: Record<string, object>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, object>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  return new Map(Object.entries(raw));
}
