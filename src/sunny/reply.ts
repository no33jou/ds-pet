import { parseReaction } from "./reactions.ts";
import { parseSticker } from "./stickers.ts";

/** What the model's answer asks for, with every delivery tag taken out of the words. */
export type Reply = {
  text: string;
  /** `[[reaction:赞]]`: a sticker reaction on the message being answered. */
  reaction?: string;
  /** `[[sticker:收到]]`: one of the fish's own stickers, after the words. */
  sticker?: string;
  /** `[[voice]]`: speak the words instead of writing them. */
  voice: boolean;
};

const voiceTag = /\[\[voice\]\]/gi;

/**
 * How a reply is delivered is the model's to say, in tags: getting
 * information is a tool call, choosing the bubble is not worth a second model round.
 */
export function parseReply(raw: string): Reply {
  const voice = voiceTag.test(raw);
  voiceTag.lastIndex = 0;
  const { keyword, text: rest } = parseReaction(raw.replace(voiceTag, ""));
  const { name, text } = parseSticker(rest);
  return { text, voice, ...(keyword ? { reaction: keyword } : {}), ...(name ? { sticker: name } : {}) };
}
