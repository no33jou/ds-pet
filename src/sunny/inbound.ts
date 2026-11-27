export type Attachment = { kind: "image" | "video" | "file" | "sticker"; url: string; name?: string; size?: number; mime?: string };

export type Chat = { kind: "group"; groupId: bigint } | { kind: "dm"; userId: bigint };

/** A Sunny message reduced to what ds-pet reasons about. */
export type InboundMessage = {
  id: string;
  fromUserId: bigint;
  chat: Chat;
  /** For voice, the IM server's transcript; for a picture or file, its `[图片]` / `[文件]` placeholder or caption. */
  text: string;
  voice: boolean;
  /** Pictures, videos and files the message carries; fetched only when a report needs them. */
  attachments?: Attachment[];
  mentionedUserIds: bigint[];
  mentionsAll: boolean;
  createdAtMs: number;
  isEncrypted: boolean;
  /** The message this one replies to, when it is a reply. */
  quoted?: { id: string; fromUserId: bigint; text: string };
  /** Delivered by a catch-up rather than a live push. */
  replay: boolean;
};

export function chatKey(chat: Chat): string {
  return chat.kind === "group" ? `group:${chat.groupId}` : `dm:${chat.userId}`;
}

/** The inverse of `chatKey`: where to send a reply to something stored by key. */
export function chatFromKey(key: string): Chat | undefined {
  const match = /^(group|dm):(\d+)$/.exec(key);
  if (!match) return undefined;
  return match[1] === "group" ? { kind: "group", groupId: BigInt(match[2]!) } : { kind: "dm", userId: BigInt(match[2]!) };
}

/** `notifications/claude/channel` params as the IM server sends them: every meta value a string. */
export type ChannelParams = { content: string; meta: Record<string, string | undefined> };

const uid = /^\d+$/;

const readKinds = new Set(["text", "voice", "image", "video", "file", "sticker"]);
const attachmentKinds = new Set(["image", "video", "file", "sticker"]);

/**
 * A URL the pet may download. It comes straight from the sender's message, so a crafted one could
 * point at this Mac or its LAN (`http://127.0.0.1:…`) and land that page in a 飞书 record.
 * shortcut: a public name that resolves to a private address still passes; pin Sunny's CDN host if that matters.
 */
export function fetchableUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  // IP literals (v4, or v6 in brackets) and local names: a CDN is never addressed that way.
  return !/^\d+(\.\d+){0,3}$|^\[|^0x/.test(host) && host !== "localhost" && !/\.(local|localhost|internal|lan|home)$/.test(host);
}

/** The IM server's `attachments` meta (a JSON array) → the entries the pet can fetch; junk is dropped, never thrown. */
export function parseAttachments(raw: string | undefined): Attachment[] {
  let list: unknown;
  try {
    list = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: Record<string, unknown>) => {
    if (!item || !attachmentKinds.has(String(item.kind)) || typeof item.url !== "string" || !fetchableUrl(item.url)) return [];
    return [{
      kind: item.kind as Attachment["kind"],
      url: item.url,
      ...(typeof item.name === "string" && item.name ? { name: item.name } : {}),
      ...(Number(item.size) > 0 ? { size: Number(item.size) } : {}),
      ...(typeof item.content_type === "string" && item.content_type ? { mime: item.content_type } : {}),
    }];
  });
}

/**
 * An IM server push → InboundMessage. Undefined for anything the pet does not read: other kinds
 * (locations…), a sticker / picture / video / file message with nothing fetchable, and malformed meta. The server already dropped
 * own echoes, drafts and revokes.
 */
export function fromChannel({ content, meta }: ChannelParams, nowMs: number, staleAfterMs: number): InboundMessage | undefined {
  const chat = chatFromKey(meta.chat_id ?? "");
  const kind = meta.kind ?? "text";
  if (!chat || !meta.message_id || !uid.test(meta.user_id ?? "") || !readKinds.has(kind)) return undefined;
  const attachments = parseAttachments(meta.attachments);
  // A picture / video / file message is only worth reading for what it carries.
  if (attachmentKinds.has(kind) && attachments.length === 0) return undefined;
  const createdAtMs = Number(meta.ts ?? 0);
  const replyFrom = meta.reply_to_user_id ?? "";
  return {
    id: meta.message_id,
    fromUserId: BigInt(meta.user_id!),
    chat,
    text: content,
    voice: kind === "voice",
    ...(attachments.length > 0 ? { attachments } : {}),
    mentionedUserIds: (meta.mentions ?? "").split(",").filter((id) => uid.test(id)).map(BigInt),
    mentionsAll: meta.mentions_all === "true",
    createdAtMs,
    isEncrypted: meta.encrypted === "true",
    quoted: meta.reply_to && uid.test(replyFrom)
      ? { id: meta.reply_to, fromUserId: BigInt(replyFrom), text: meta.reply_to_text ?? "" }
      : undefined,
    // The server pushes catch-up and live alike; age decides, as the gate's own stale check does.
    replay: nowMs - createdAtMs > staleAfterMs,
  };
}
