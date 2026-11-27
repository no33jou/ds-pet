import { logger } from "../log.ts";
import type { Im } from "./im.ts";
import { chatKey, type Chat } from "./inbound.ts";

const log = logger("sender");

export type Outgoing = {
  chat: Chat;
  text: string;
  /** Mention these users; the IM server prepends their `@name` to the text. */
  mention?: bigint[];
  replyTo?: string;
};

type Sent = { message_id: string };

/** Sending goes through the IM server's tools; it synthesizes voice itself. */
export class Sender {
  #im: Im;

  constructor(im: Im) {
    this.#im = im;
  }

  async send({ chat, text, mention = [], replyTo }: Outgoing): Promise<string> {
    const { message_id } = await this.#im.call<Sent>("send_message", {
      chat_id: chatKey(chat),
      text,
      reply_to: replyTo,
      mention_user_ids: mention.map(String),
    });
    log.debug("sent", { chat: chat.kind, id: message_id });
    return message_id;
  }

  /** `sticker` is an entry of the pet's stickers.json, as `create_sticker` returned it. */
  async sendSticker(chat: Chat, sticker: object, replyTo?: string): Promise<string> {
    const { message_id } = await this.#im.call<Sent>("send_sticker", { chat_id: chatKey(chat), sticker, reply_to: replyTo });
    log.debug("sent sticker", { chat: chat.kind, id: message_id });
    return message_id;
  }

  /** `text` spoken in the IM server's voice; throws when it cannot be synthesized. */
  async sendVoice(chat: Chat, text: string): Promise<string> {
    const { message_id } = await this.#im.call<Sent>("send_voice", { chat_id: chatKey(chat), text });
    log.debug("sent voice", { chat: chat.kind, id: message_id, chars: text.length });
    return message_id;
  }

  /** A reaction on someone's message. Never throws: decoration must not cost the reply. */
  async react(chat: Chat, messageId: string, keyword: string): Promise<boolean> {
    try {
      await this.#im.call("react", { chat_id: chatKey(chat), message_id: messageId, reaction: keyword });
      return true;
    } catch (error) {
      log.warn("reaction failed", { messageId, keyword, error: String(error) });
      return false;
    }
  }
}
