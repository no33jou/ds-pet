import type { Config } from "../config.ts";
import { logger } from "../log.ts";
import type { Im } from "./im.ts";
import type { Chat } from "./inbound.ts";

const log = logger("directory");

const ttlMs = 6 * 60 * 60 * 1000;

/** Display names for users (the IM server's `get_users`, cached) and groups (from config). */
export class Directory {
  #im: Im;
  /** Live: `@大肥鱼 /init 群名` adds to it while the fish runs. */
  #groups: Config["sunny"]["groups"];
  #users = new Map<string, { name: string; at: number }>();

  constructor(im: Im, config: Config) {
    this.#im = im;
    this.#groups = config.sunny.groups;
  }

  groupName(groupId: bigint): string {
    return this.#groups.find((group) => group.id === groupId.toString())?.name ?? `群${groupId}`;
  }

  chatName(chat: Chat): string {
    return chat.kind === "group" ? this.groupName(chat.groupId) : `私聊`;
  }

  async userName(userId: bigint): Promise<string> {
    return (await this.userNames([userId])).get(userId.toString()) ?? fallback(userId);
  }

  async userNames(userIds: bigint[]): Promise<Map<string, string>> {
    const now = Date.now();
    const missing = userIds.filter((id) => {
      const hit = this.#users.get(id.toString());
      return !hit || now - hit.at > ttlMs;
    });
    if (missing.length > 0) {
      try {
        const { users } = await this.#im.call<{ users: { id: string; name: string; username: string }[] }>("get_users", {
          user_ids: missing.map(String),
        });
        for (const user of users) {
          this.#users.set(user.id, { name: user.name || user.username || fallback(BigInt(user.id)), at: now });
        }
      } catch (error) {
        log.warn("get_users failed", { error: String(error) });
      }
    }
    return new Map(userIds.map((id) => [id.toString(), this.#users.get(id.toString())?.name ?? fallback(id)]));
  }
}

/** What `userName` returns when Sunny would not say; never a real name to search by. */
export const fallback = (userId: bigint) => `鱼片${userId.toString().slice(-4)}`;
