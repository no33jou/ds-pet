import type { ChatLine, Memory } from "../memory/store.ts";
import type { Model } from "./deepseek.ts";

/**
 * One change to long-term memory, Hy-Memory style: a new fact, a restatement of a known one,
 * or the removal of one that turned out wrong or stale. `who` names the person an `add`
 * is about, as the transcript spells them.
 */
export type MemoryOp =
  | { op: "add"; content: string; about: "person" | "group" | "self"; who?: string; personTrait: boolean; keywords?: string }
  | { op: "update"; id: number; content: string; keywords?: string }
  | { op: "delete"; id: number };

/** Something someone asked of the fish itself: 「你能不能少发点 reaction」. */
export type Wish = { who: string; content: string };

export type Extraction = { ops: MemoryOp[]; summary?: string; wishes: Wish[] };

const maxAdds = 5;
const maxWishes = 3;
export const summaryMaxChars = 400;

const instruction = `你是记忆整理员。输入有三部分：之前的话题摘要、已有记忆（带 id）、新的一段聊天。
1. 从新聊天里提炼值得长期记住的事实，并和已有记忆对账：
   - 新事实 → {"op":"add","content":"一句话，第三人称","about":"person|group|self","who":"说话人名字","personTrait":false,"keywords":"闪退 崩溃 crash"}
     keywords 是 3–5 个以后别人可能用来提起这件事、但 content 里没有的说法（同义词、近义词、英文、上位词），空格分隔，用来以后搜得到。
     about=person 表示关于 who 这个人；group 表示关于这个群/这件事；self 表示关于大肥鱼自己。
     personTrait 只有当它是 who 公开、任何场合都能提的个人属性（称呼、职位、长期偏好）时为 true；工作内容、情绪、隐私、涉及他人一律 false。
   - 已有记忆被新聊天更新了（状态变了、说法更准了）→ {"op":"update","id":12,"content":"合并后的一句话","keywords":"同上"}
   - 已有记忆和新事实重复 → 不要 add，必要时 update 那条
   - 已有记忆被证明错了或过时了 → {"op":"delete","id":9}
   规则：一个人的事实不能拿来改另一个人的记忆；入群、退群、撤回、系统提示这类噪声不记；不确定的不记；没有就返回空数组。
   大肥鱼自己的事只记它在这里做过、答应过的具体事情（帮谁分析了什么、答应了什么）。它的人设（自称、口头禅、爱吃什么、性格、MBTI）不记，人设文件里有；它能不能做某件事（能不能发语音、连没连飞书、能不能识图）也不记，能力会升级，记下来就过时了。
2. 更新话题摘要：按话题分条，每条「· 话题：现状/定了什么/谁在跟」，不超过 60 字，最多 5 条；旧话题没再提就保留，太久没提的可以删。摘要里同样不写大肥鱼会不会做某事。
3. 群友对大肥鱼本身（这个聊天机器人）提的要求、吐槽、希望它改进或新增的能力，放进 wishes：{"who":"说话人名字","content":"一句话写清要它怎么改"}。只收冲着大肥鱼本身的；让它帮忙记的产品 bug / 需求不算；「已记下的进化需求」里有的不要重复。没有就返回空数组。
返回 JSON：{"ops":[…],"summary":"· …\\n· …","wishes":[…]}`;

function render(lines: ChatLine[]): string {
  return lines.map((line) => `${line.isSelf ? "大肥鱼" : line.speakerName}：${line.text}`).join("\n");
}

/**
 * One model call per window: extraction, reconciliation against `known` and the rolling
 * summary together. The answer is untrusted — ops naming memories it was not shown are dropped.
 */
export async function extractMemories(
  model: Model,
  input: { lines: ChatLine[]; known: Memory[]; summary: string; wishes?: string[] },
): Promise<Extraction> {
  const known = input.known.map((memory) => `#${memory.id} ${memory.content}`).join("\n") || "（无）";
  const result = await model.completeJSON<{ ops?: unknown[]; summary?: unknown; wishes?: unknown[] }>([
    { role: "system", content: instruction },
    {
      role: "user",
      content: [
        `## 之前的话题摘要\n${input.summary || "（无）"}`,
        `## 已有记忆\n${known}`,
        ...(input.wishes?.length ? [`## 已记下的进化需求\n${input.wishes.map((wish) => `- ${wish}`).join("\n")}`] : []),
        `## 新的聊天\n${render(input.lines)}`,
      ].join("\n\n"),
    },
  ], { tag: "learn" });
  const ids = new Set(input.known.map((memory) => memory.id));
  const ops = (result.ops ?? []).flatMap((raw): MemoryOp[] => {
    const op = raw as Record<string, unknown>;
    const content = typeof op.content === "string" ? op.content.trim() : "";
    const id = typeof op.id === "number" ? op.id : Number(op.id);
    const keywords = typeof op.keywords === "string" ? op.keywords.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    switch (op.op) {
      case "add": {
        if (!content) return [];
        const about = op.about === "person" || op.about === "self" ? op.about : "group";
        const who = typeof op.who === "string" && op.who.trim() ? op.who.trim() : undefined;
        return [{ op: "add", content, about, ...(who ? { who } : {}), personTrait: op.personTrait === true, ...(keywords ? { keywords } : {}) }];
      }
      case "update":
        return ids.has(id) && content ? [{ op: "update", id, content, ...(keywords ? { keywords } : {}) }] : [];
      case "delete":
        return ids.has(id) ? [{ op: "delete", id }] : [];
      default:
        return [];
    }
  });
  const adds = ops.filter((op) => op.op === "add").slice(0, maxAdds);
  const summary = typeof result.summary === "string" ? result.summary.trim().slice(0, summaryMaxChars) : undefined;
  const wishes = (Array.isArray(result.wishes) ? result.wishes : []).flatMap((raw): Wish[] => {
    const wish = raw as Record<string, unknown>;
    const content = typeof wish.content === "string" ? wish.content.trim().slice(0, 200) : "";
    return content && typeof wish.who === "string" ? [{ who: wish.who.trim(), content }] : [];
  });
  return { ops: [...adds, ...ops.filter((op) => op.op !== "add")], ...(summary ? { summary } : {}), wishes: wishes.slice(0, maxWishes) };
}
