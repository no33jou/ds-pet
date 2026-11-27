import type { Tool } from "../brain/deepseek.ts";
import type { Platform, WorkKind } from "../config.ts";
import type { InboundMessage } from "../sunny/inbound.ts";
import type { ConfirmReply } from "./cards.ts";
import { kindLabel } from "./cards.ts";
import { advanceStates, platformLabel } from "./requirements.ts";
import type { Secretary } from "./secretary.ts";

/** Owner words that may mean records are in play; the tool set below hangs off this. */
const recordWords = /记|bug|需求|报错|闪退|崩溃|卡顿|卡死|不显示|打不开|发不出|收不到|失败|异常|问题|故障|优化|新增|支持|希望|建议|改|平台|开发|设计|指派|标题|优先级|P[012]|SP[BT]-?\d|看板|进度|任务|候选|拆|确认|合并|忽略|作废|完成|验收|打回|修好|开始做|状态/i;

/**
 * Whether an owner's message may be about records. False still gets `record_draft` (an implicit
 * report is never lost), but drops the edit / advance / board / split tools and the 2.7 KB skill:
 * every tool listed is a choice the model makes on every turn.
 */
export function recordIntent(text: string): boolean {
  return recordWords.test(text);
}

const platforms: Platform[] = ["ios", "android", "mac", "web", "backend"];
const priorities = ["P0", "P1", "P2"];
const roles = ["指派人", "开发", "PM", "设计"];

type Args = { kind?: unknown; card?: unknown; view?: unknown; id?: unknown; action?: unknown; title?: unknown; priority?: unknown; platforms?: unknown; people?: unknown; confirm?: unknown };

const peopleSchema = {
  type: "object",
  description: "要填的人，键是字段名：Bug 表用「指派人」，需求表用「开发」「PM」「设计」；值是名字",
  properties: Object.fromEntries(roles.map((role) => [role, { type: "string" }])),
  additionalProperties: false,
};

/** 「开发 alex，设计 Dana」: the form `resolveAssignees` reads. */
const peopleText = (people: unknown) =>
  people && typeof people === "object"
    ? Object.entries(people as Record<string, unknown>)
        .filter(([role, name]) => roles.includes(role) && typeof name === "string" && name.trim())
        .map(([role, name]) => `${role} ${(name as string).trim().replace(/\s+/g, "")}`)
        .join("，")
    : "";

const platformList = (value: unknown) => (Array.isArray(value) ? platforms.filter((platform) => value.includes(platform)) : []);
const priorityOf = (value: unknown) => (typeof value === "string" && priorities.includes(value.toUpperCase()) ? value.toUpperCase() : undefined);
const kindOf = (value: unknown): WorkKind | undefined => (value === "bug" || value === "todo" ? value : undefined);

/**
 * The chat model's hands on the record flow: draft a card, edit it, decide it.
 * The model judges *whether* and *what*; this file holds what it may not decide (secretary.ts does the work):
 * only the owner's turn gets these tools, nothing reaches Bitable without a preview the owner has
 * already seen, and a card drafted in this turn cannot be confirmed in it.
 */
export function cardTools(secretary: Secretary, message: InboundMessage, flow = "", team = true, record = true): { tools: Tool[]; lines: string[] } {
  const advance = advanceTool(secretary, message);
  if (!secretary.isOwner(message.fromUserId)) {
    // A teammate on the record may move it (secretary checks who); nothing else.
    return team ? { tools: [advance.tool], lines: [advance.line] } : { tools: [], lines: [] };
  }
  /** Cards this turn drafted: shown to the owner only once the turn is over. */
  const drafted = new Set<number>();
  const pending = secretary.pendingCards();
  const quoted = secretary.cardAnswered(message);
  const fail = (error: unknown) => `没办成：${error instanceof Error ? error.message : String(error)}`;
  const parse = (args: string) => (JSON.parse(args || "{}") ?? {}) as Args;
  const cardOf = (args: Args) => (typeof args.card === "number" ? args.card : typeof args.card === "string" ? Number(args.card.replace(/^#/, "")) : NaN);
  const act = async (id: number, reply: ConfirmReply) => {
    const done = await secretary.answerCard(message, id, reply);
    if (done) secretary.noteActed(message.id);
    return done ? `${done}。已经在聊天里回过主人了，你不用再复述，只输出 [skip] 或一句很短的话` : `#${id} 不存在或已经处理过了`;
  };

  const draft: Tool = {
    spec: {
      type: "function",
      function: {
        name: "record_draft",
        description: "把主人要记的 bug / 需求整理成候选卡，在聊天里出预览等主人确认。不写飞书。报告是主人这条消息回复的那条；没回复就是这条消息本身。",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["bug", "todo", "auto"], description: "主人说了是 bug 还是需求就照填，没说用 auto" },
            platforms: { type: "array", items: { type: "string", enum: platforms }, description: "主人说的端；没说就不给" },
            priority: { type: "string", enum: priorities },
            people: peopleSchema,
          },
          required: ["kind"],
          additionalProperties: false,
        },
      },
    },
    async run(args) {
      // One report, one draft per message: a second call would only card the same thing twice.
      if (drafted.size > 0) return `这一轮已经出过预览 ${[...drafted].map((id) => `#${id}`).join("、")}；要改用 card_update`;
      try {
        const ask = parse(args);
        const kind = ask.kind === "bug" || ask.kind === "todo" ? ask.kind : "auto";
        const priority = priorityOf(ask.priority);
        const ids = await secretary.capture(message, kind, { platforms: platformList(ask.platforms), ...(priority ? { priority } : {}), people: peopleText(ask.people) });
        for (const id of ids) drafted.add(id);
        secretary.noteActed(message.id);
        return ids.length === 0
          ? "没看出这是 bug 还是需求，已经在聊天里请主人说具体点"
          : `已出预览 ${ids.map((id) => `#${id}`).join("、")}，等主人确认；这一轮不能替他确认。不用复述预览内容，只输出 [skip] 或一句很短的话`;
      } catch (error) {
        return fail(error);
      }
    },
  };

  const update: Tool = {
    spec: {
      type: "function",
      function: {
        name: "card_update",
        description: "改一张待确认的卡：类型、标题、等级、端、人。改完重新出预览；confirm = true 表示主人在同一句里已经说了确认，改完直接写进飞书（有名字对不上、按端分单、疑似重复时仍会先出预览）。",
        parameters: {
          type: "object",
          properties: {
            card: { type: "integer", description: "卡号，#4 就是 4" },
            kind: { type: "string", enum: ["bug", "todo"] },
            title: { type: "string" },
            priority: { type: "string", enum: priorities },
            platforms: { type: "array", items: { type: "string", enum: platforms }, description: "改成这些端，替换原来的" },
            people: peopleSchema,
            confirm: { type: "boolean", description: "主人这句话里明确说了「确认 / 提交 / 记吧」才给 true" },
          },
          required: ["card"],
          additionalProperties: false,
        },
      },
    },
    async run(args) {
      try {
        const ask = parse(args);
        const id = cardOf(ask);
        const kind = kindOf(ask.kind);
        const priority = priorityOf(ask.priority);
        const named = platformList(ask.platforms);
        const title = typeof ask.title === "string" && ask.title.trim() ? ask.title.trim().slice(0, 60) : undefined;
        const confirm = ask.confirm === true && !drafted.has(id);
        return await act(id, {
          action: "edit",
          ...(kind ? { kind } : {}),
          ...(priority ? { priority } : {}),
          ...(named.length > 0 ? { platforms: named } : {}),
          ...(title ? { title } : {}),
          assignments: peopleText(ask.people),
          ...(confirm ? { confirm } : {}),
        });
      } catch (error) {
        return fail(error);
      }
    },
  };

  const decide: Tool = {
    spec: {
      type: "function",
      function: {
        name: "card_decide",
        description: "主人对一张待确认的卡拍板：confirm 写进飞书，cancel 作废，merge 追加到它重复的那条记录下面。",
        parameters: {
          type: "object",
          properties: {
            card: { type: "integer", description: "卡号，#4 就是 4" },
            action: { type: "string", enum: ["confirm", "cancel", "merge"] },
          },
          required: ["card", "action"],
          additionalProperties: false,
        },
      },
    },
    async run(args) {
      try {
        const ask = parse(args);
        const id = cardOf(ask);
        const action = ({ confirm: "record", cancel: "ignore", merge: "merge" } as const)[String(ask.action) as "confirm"];
        if (!action) return "action 只能是 confirm / cancel / merge";
        if (action === "record" && drafted.has(id)) return `#${id} 是这一轮刚出的预览，要等主人看过、下一条消息里说确认才能写`;
        return await act(id, { action });
      } catch (error) {
        return fail(error);
      }
    },
  };

  const cards = pending.map((card) => {
    const who = Object.entries(card.assignees).flatMap(([field, users]) => (users.length ? [`${field} ${users.map((user) => user.name).join("、")}`] : []));
    return `#${card.id} ${kindLabel[card.kind]}「${card.title}」${card.priority} · ${platformLabel(card.platforms)}${who.length ? ` · ${who.join(" · ")}` : ""}${card.duplicateOf ? ` · 疑似重复 ${card.duplicateOf}` : ""}`;
  });
  const board: Tool = {
    spec: {
      type: "function",
      function: {
        name: "lark_board",
        description: "把主人的看板发到主人私聊：mine = 他自己没做完的任务，project = 整个项目进度，today / week = 今天 / 本周记了什么，cards = 待处理的候选卡。",
        parameters: { type: "object", properties: { view: { type: "string", enum: ["mine", "project", "today", "week", "cards"] } }, required: ["view"], additionalProperties: false },
      },
    },
    async run(args) {
      try {
        const view = String(parse(args).view ?? "");
        if (!["mine", "project", "today", "week", "cards"].includes(view)) return "view 只能是 mine / project / today / week / cards";
        const text = await secretary.showBoard(view as "mine");
        secretary.noteActed(message.id);
        return message.chat.kind === "group"
          ? "已经私聊发给主人了（任务列表不发在群里）。在群里只说一句「私聊发你了」"
          : `已经发给主人了，内容如下（不用复述，只输出 [skip]，或补一句看法）：\n${text}`;
      } catch (error) {
        return fail(error);
      }
    },
  };

  /** A split proposed in this turn: applying it waits for the owner's next message. */
  let proposed = false;
  const split: Tool = {
    spec: {
      type: "function",
      function: {
        name: "record_split",
        description: "拆需求：propose 把一条需求（SPT）拆成子需求，方案私聊发给主人等他批；主人批了用 apply 建子需求，不要了用 cancel。",
        parameters: {
          type: "object",
          properties: { action: { type: "string", enum: ["propose", "apply", "cancel"] }, id: { type: "string", description: "propose 时要拆的需求编号，如 SPT-12" } },
          required: ["action"],
          additionalProperties: false,
        },
      },
    },
    async run(args) {
      try {
        const ask = parse(args);
        const action = String(ask.action ?? "");
        if (!["propose", "apply", "cancel"].includes(action)) return "action 只能是 propose / apply / cancel";
        // Applying writes records: only a proposal the owner has already seen, never one made in this turn.
        if (action === "apply" && proposed) return "拆分方案是这一轮刚出的，要等主人看过、下一条消息里批了才能建";
        if (action === "propose") proposed = true;
        const text = await secretary.splitRecord(action as "propose", typeof ask.id === "string" ? ask.id : undefined);
        secretary.noteActed(message.id);
        return `${text}\n（已经私聊发给主人了，不用复述）`;
      } catch (error) {
        return fail(error);
      }
    },
  };

  // A plain chat turn keeps only the draft tool: no card to edit, no board asked for, no skill to read.
  if (!record) {
    return {
      tools: [draft],
      lines: ["- 记录 Bug / 需求（只听主人的）：主人要把一件事记成 bug / 需求，用 record_draft 出预览，主人确认后才写进飞书"],
    };
  }
  return {
    tools: [draft, update, decide, advance.tool, board, split],
    lines: [
      "- 记录 Bug / 需求（只听主人的）：record_draft 出预览，card_update 改卡，card_decide 确认 / 作废 / 合并。先预览、主人确认后才写进飞书",
      ...(cards.length > 0 ? [`  - 待确认的卡：${cards.join("；")}`] : []),
      ...(quoted ? [`  - 主人这条是在回 #${quoted}`] : []),
      advance.line,
      "- 看板：lark_board 把主人的任务、项目进度、今天 / 本周记录、待处理候选卡发到主人私聊",
      "- 拆需求：record_split 出拆分方案给主人批，批了再建子需求",
      ...(flow ? [flow] : []),
    ],
  };
}

/** 「SPT-12 做完了」 in words the model reads: moving a record's 状态. Who may is checked by the secretary. */
function advanceTool(secretary: Secretary, message: InboundMessage): { tool: Tool; line: string } {
  const states = [...new Set([...advanceStates("bug"), ...advanceStates("todo")])];
  return {
    line: `- 推状态：有人说某条记录开始做 / 做完 / 修好 / 验收通过 / 打回了，用 record_advance 改它的状态（Bug：${advanceStates("bug").join(" / ")}；需求：${advanceStates("todo").join(" / ")}）。只是在问进度就别改`,
    tool: {
      spec: {
        type: "function",
        function: {
          name: "record_advance",
          description: "改一条飞书记录的状态。只有主人、记录上的人和测试能改，程序会检查。",
          parameters: {
            type: "object",
            properties: { id: { type: "string", description: "记录编号，如 SPB-0123 / SPT-45" }, state: { type: "string", enum: states } },
            required: ["id", "state"],
            additionalProperties: false,
          },
        },
      },
      async run(args) {
        try {
          const ask = (JSON.parse(args || "{}") ?? {}) as { id?: unknown; state?: unknown };
          const result = await secretary.moveRecord(message, String(ask.id ?? ""), String(ask.state ?? ""));
          if (!result.sent) return result.text;
          secretary.noteActed(message.id);
          return `${result.text}（已经在聊天里回了，不用复述）`;
        } catch (error) {
          return `没办成：${error instanceof Error ? error.message : String(error)}`;
        }
      },
    },
  };
}
