import type { Memory, Store } from "./store.ts";

/** How a chat key or a person is named to the owner. */
export type Names = { chat(key: string): Promise<string> | string; user(id: string): Promise<string> };

const listLimit = 15;

/**
 * The owner's view of memory and of the wish list, DM only:
 *   记忆                 how much each chat taught
 *   记忆 <群名|关键词>    what one group taught, or a search over everything
 *   忘掉 #12 #13         delete memories
 *   进化清单             open wishes
 *   进化 3 完成 / 不做    close one
 * Returns the answer, or undefined when the text is none of these.
 */
export async function ownerMemoryCommand(text: string, store: Store, names: Names, groups: { id: string; name: string }[]): Promise<string | undefined> {
  const said = text.trim();
  const forget = said.match(/^(?:忘掉|删记忆|删除记忆)\s*((?:#?\d+[\s,，、]*)+)$/);
  if (forget) {
    const ids = [...forget[1]!.matchAll(/\d+/g)].map((match) => Number(match[0]));
    const gone = ids.filter((id) => store.memory(id) && (store.deleteMemory(id), true));
    return gone.length > 0 ? `忘掉了 ${gone.map((id) => `#${id}`).join(" ")}` : "没找到这几条记忆";
  }
  const wish = said.match(/^进化\s*#?(\d+)\s*(完成|做完了|done|不做|算了|删掉)$/);
  if (wish) {
    const done = /完成|做完了|done/.test(wish[2]!);
    return store.resolveWish(Number(wish[1]), done ? "done" : "dropped") ? `进化 #${wish[1]} ${done ? "完成啦" : "不做了"}` : `没有待办的进化 #${wish[1]}`;
  }
  if (/^(进化清单|进化需求|进化列表)$/.test(said)) {
    const open = store.wishes("open");
    if (open.length === 0) return "进化清单是空的～";
    const lines = await Promise.all(open.map(async (item) => `#${item.id} ${item.whoName}（${await names.chat(item.sourceChat)}）：${item.content}`));
    return [`进化清单 ${open.length} 条：`, ...lines, "回「进化 3 完成」或「进化 3 不做」关掉一条。"].join("\n");
  }
  if (said === "记忆" || said === "记忆统计") {
    const counts = store.memoryCounts();
    if (counts.length === 0) return "本鱼还什么都没记～";
    const byChat = new Map<string, number>();
    for (const row of counts) byChat.set(row.sourceChat, (byChat.get(row.sourceChat) ?? 0) + row.count);
    const lines = await Promise.all([...byChat].sort((a, b) => b[1] - a[1]).map(async ([key, count]) => `- ${await names.chat(key)}：${count} 条`));
    const total = counts.reduce((sum, row) => sum + row.count, 0);
    return [`一共记了 ${total} 条：`, ...lines, "「记忆 群名」看一个群记了什么，「记忆 关键词」搜，「忘掉 #12」删。"].join("\n");
  }
  const query = said.match(/^记忆\s+(.+)$/)?.[1]?.trim();
  if (!query) return undefined;
  const group = groups.find((candidate) => candidate.name === query || candidate.id === query);
  const found = group ? store.memoriesFrom(`group:${group.id}`, listLimit) : store.searchMemories(query, listLimit);
  if (found.length === 0) return group ? `「${group.name}」里还没记什么` : `没有和「${query}」有关的记忆`;
  const lines = await Promise.all(found.map(async (memory) => `#${memory.id} [${await label(memory, names)}] ${memory.content}`));
  return [...lines, "记错的回「忘掉 #编号」。"].join("\n");
}

async function label(memory: Memory, names: Names): Promise<string> {
  switch (memory.visibility) {
    case "person":
      return `印象·${await names.user(memory.subjectId ?? "")}`;
    case "private":
      return `私聊·${await names.user(memory.subjectId ?? "")}`;
    case "group":
      return `群·${await names.chat(`group:${memory.groupId}`)}`;
    case "owner":
      return "工作";
    case "global":
      return "自己";
  }
}
