import { readFileSync } from "node:fs";
import type { Config } from "../src/config.ts";
import type { Store } from "../src/memory/store.ts";
import { cardTools } from "../src/secretary/actions.ts";
import type { Secretary } from "../src/secretary/secretary.ts";
import type { InboundMessage } from "../src/sunny/inbound.ts";

export const selfId = 900n;
export const ownerId = 100n;
export const groupId = 555n;

export function testConfig(): Config {
  const config = JSON.parse(readFileSync("config/ds-pet.example.json", "utf8")) as Config;
  // Query tests opt in explicitly; baseline fixtures have no query tools.
  delete config.query;
  config.owner.sunnyUserId = ownerId.toString();
  config.sunny.groups = [{ id: groupId.toString(), name: "测试群" }];
  return config;
}

export function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    id: `m${Math.random().toString(36).slice(2)}`,
    fromUserId: 200n,
    chat: { kind: "group", groupId },
    text: "大家好",
    voice: false,
    mentionedUserIds: [],
    mentionsAll: false,
    createdAtMs: Date.now(),
    isEncrypted: false,
    replay: false,
    ...overrides,
  };
}

/** The owner's answer (「确认」 by default) to the latest capture preview, as a reply to it in the group. */
export async function answerPreview(secretary: Pick<Secretary, "onThread">, store: Store, text = "确认") {
  const card = store.latestPendingCandidate();
  if (!card) throw new Error("no pending preview");
  return secretary.onThread(inbound({ fromUserId: ownerId, text, quoted: { id: "preview", fromUserId: selfId, text: "📝" } }), `card:${card.id}`);
}

/** The owner's chat model calling a record tool (secretary/actions.ts) in a fresh message. */
export async function useTool(secretary: Secretary, name: string, args: object, text = "") {
  const tool = cardTools(secretary, inbound({ fromUserId: ownerId, text })).tools.find((candidate) => candidate.spec.function.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.run(JSON.stringify(args));
}
