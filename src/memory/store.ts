import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Platform, WorkKind } from "../config.ts";
import { recallWhere, type MemoryScope, type Scene, type Visibility } from "./visibility.ts";

/**
 * No CHECK on `status`: the first version had one, and SQLite cannot alter it, so every new status
 * meant rebuilding the table (see #rebuildWorkRuns). `RunStatus` is the guard now.
 */
const workRunsTable = `CREATE TABLE IF NOT EXISTS work_runs (
  id INTEGER PRIMARY KEY,
  workspace TEXT NOT NULL,
  agent TEXT NOT NULL,
  prompt TEXT NOT NULL,
  thread_id TEXT,
  origin_chat TEXT NOT NULL,
  origin_message_id TEXT,
  status TEXT NOT NULL,
  session_id TEXT,
  summary TEXT NOT NULL DEFAULT '',
  plan TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  lane TEXT NOT NULL DEFAULT 'heavy',
  priority INTEGER NOT NULL DEFAULT 0,
  tried TEXT NOT NULL DEFAULT '',
  route_note TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  revisions INTEGER NOT NULL DEFAULT 0,
  seconds INTEGER NOT NULL DEFAULT 0,
  cost REAL
);`;

const schema = `
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  visibility TEXT NOT NULL CHECK (visibility IN ('global', 'person', 'group', 'private', 'owner')),
  subject_id TEXT,
  group_id TEXT,
  content TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1,
  source_chat TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_recalled_at INTEGER
);
CREATE INDEX IF NOT EXISTS memories_scope ON memories (visibility, subject_id, group_id);

CREATE TABLE IF NOT EXISTS chat_log (
  id INTEGER PRIMARY KEY,
  chat TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  speaker_name TEXT NOT NULL,
  is_self INTEGER NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_log_chat ON chat_log (chat, at);

CREATE TABLE IF NOT EXISTS candidates (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('bug', 'todo')),
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  platforms TEXT NOT NULL,
  priority TEXT NOT NULL,
  quote TEXT NOT NULL,
  source_chat TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  reporter_name TEXT NOT NULL,
  duplicate_of TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'recorded', 'merged', 'ignored')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_items (
  public_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  source_chat TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_events (
  id INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  chat TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  speaker_name TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  UNIQUE (thread_id, message_id)
);
CREATE INDEX IF NOT EXISTS thread_events_thread ON thread_events (thread_id, id);
CREATE INDEX IF NOT EXISTS thread_events_message ON thread_events (message_id);

-- Pre-tokenized (CJK bigrams + words, see ftsTokens) so the stock unicode61 tokenizer can match Chinese.
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(tokens);

${workRunsTable}
CREATE INDEX IF NOT EXISTS work_runs_status ON work_runs (status, id);

CREATE TABLE IF NOT EXISTS github_events (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

-- Sunny uid ↔ 飞书 open_id. 'config' rows mirror secretary.larkUserMap.
-- github_id (GitHub node_id, stable across renames) + github_login (display cache) were added later, NULL = unknown.
-- name is a cache of the Sunny name; ids are what everything joins on. source is about 飞书 only.
CREATE TABLE IF NOT EXISTS people (
  sunny_uid TEXT PRIMARY KEY,
  lark_open_id TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('config', 'auto', 'owner')),
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS people_lark ON people (lark_open_id);


-- Every tool a chat turn ran: what was offered and how it answered,
-- so 「写不进去」 can be read back instead of guessed. Capped at write time.
CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY,
  chat TEXT NOT NULL,
  message_id TEXT,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  result TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 1,
  ms INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_calls_chat ON tool_calls (chat, at);
CREATE INDEX IF NOT EXISTS tool_calls_message ON tool_calls (message_id);

-- What people asked of the fish itself, for the owner to act on.
CREATE TABLE IF NOT EXISTS wishes (
  id INTEGER PRIMARY KEY,
  content TEXT NOT NULL,
  who_id TEXT NOT NULL,
  who_name TEXT NOT NULL,
  source_chat TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
`;

export type Memory = MemoryScope & { id: number; content: string; weight: number; createdAt: number };

export type ChatLine = {
  speakerId: string;
  speakerName: string;
  isSelf: boolean;
  text: string;
  at: number;
  /** Sunny message id; absent on rows logged before reply chains were kept. */
  messageId?: string;
  /** The message this one replies to. */
  replyTo?: string;
};

/** A chat line as stored: `id` orders lines within the log and drives the extraction cursor. */
export type LoggedLine = ChatLine & { id: number };

export type Wish = { id: number; content: string; whoId: string; whoName: string; sourceChat: string; status: "open" | "done" | "dropped"; createdAt: number };

export type GithubUser = { id: string; login: string };
export type Person = { sunnyUid: string; larkOpenId: string; name: string; source: "config" | "auto" | "owner"; at: number; github?: GithubUser };
type PersonRow = { sunny_uid: string; lark_open_id: string; name: string; source: Person["source"]; at: number; github_id: string | null; github_login: string | null };
const toPerson = (row: PersonRow): Person => ({
  sunnyUid: row.sunny_uid,
  larkOpenId: row.lark_open_id,
  name: row.name,
  source: row.source,
  at: row.at,
  ...(row.github_id ? { github: { id: row.github_id, login: row.github_login ?? "" } } : {}),
});

/**
 * A file a report brought. Known by its URL until something needs the bytes: a picture when it is
 * recognized, anything when a record is written. `path` is set once it has been downloaded.
 */
export type ReportFile = {
  kind: "image" | "video" | "file";
  url: string;
  name?: string;
  /** In bytes, as Sunny reported it; 0 when unknown. */
  size: number;
  mime?: string;
  messageId: string;
  index: number;
  path?: string;
};

export type Candidate = {
  id: number;
  kind: WorkKind;
  title: string;
  detail: string;
  platforms: Platform[];
  priority: string;
  quote: string;
  sourceChat: string;
  sourceMessageId: string;
  reporterId: string;
  reporterName: string;
  /** Public id (SPB-0098) of an open record that looks like the same issue. */
  duplicateOf: string | null;
  /** The same issue already recorded for another platform (「SPB-0100（Android）」): a record of its own, named on this one. */
  related: string[];
  /** The report's pictures, videos and files; downloaded and uploaded only when the record is written. */
  attachments: ReportFile[];
  /** User field → who goes in it (「指派人 Dana」), resolved to 飞书 open_ids when the owner named them. */
  assignees: Record<string, { id: string; name: string }[]>;
  status: "pending" | "recorded" | "merged" | "ignored";
  createdAt: number;
};

export type WorkItem = {
  publicId: string;
  recordId: string;
  kind: WorkKind;
  title: string;
  sourceChat: string;
  sourceMessageId: string;
  reporterId: string;
  createdAt: number;
};

/**
 * `queued` → `running` → `review` ⇄ `revising` → `approved`; an `ask` ends at `done` with no review.
 * A `queued` / `running` / `revising` run the pool is not executing is waiting for a backend —
 * which is also how a restart finds the work it interrupted.
 */
export type RunStatus = "queued" | "running" | "review" | "revising" | "approved" | "done" | "cancelled" | "failed";

/** One Worker task: a read-only agent run that ends in an answer, or a plan for review. */
export type WorkRun = {
  id: number;
  workspace: string;
  agent: string;
  prompt: string;
  threadId: string | null;
  originChat: string;
  originMessageId: string | null;
  status: RunStatus;
  sessionId: string | null;
  summary: string;
  plan: string;
  createdAt: number;
  updatedAt: number;
  lane: "ask" | "light" | "heavy";
  /** Higher starts first when backends are full. */
  priority: number;
  /** Backends this run failed over from (out of quota, not logged in). */
  tried: string[];
  /** Why the first choices were passed over: 「claude 冷却到 15:40」. */
  routeNote: string;
  /** The owner's 「改 …」 a revision is working on. */
  note: string;
  revisions: number;
  seconds: number;
  cost: number | null;
};

/** Per backend and lane, how runs since some point went. */
export type RunStats = { agent: string; lane: string; runs: number; ok: number; failed: number; seconds: number; cost: number; revisions: number };

/** One message folded into a Thread. */
export type ThreadEvent = {
  threadId: string;
  messageId: string;
  chat: string;
  speakerId: string;
  speakerName: string;
  text: string;
  at: number;
};

const chatLogKeep = 200;
const dayMs = 24 * 60 * 60 * 1000;

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#rebuildWorkRuns();
    this.#db.exec(schema);
    // Additive migrations: old databases gain the columns, old rows keep NULL.
    this.#addColumn("chat_log", "message_id", "TEXT");
    this.#addColumn("chat_log", "reply_to", "TEXT");
    this.#addColumn("candidates", "attachments", "TEXT");
    this.#addColumn("candidates", "assignees", "TEXT");
    this.#addColumn("candidates", "related", "TEXT");
    this.#addColumn("memories", "keywords", "TEXT");
    this.#addColumn("people", "github_id", "TEXT");
    this.#addColumn("people", "github_login", "TEXT");
    this.#backfillFts();
  }

  #addColumn(table: string, column: string, type: string) {
    const columns = this.#db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some((existing) => existing.name === column)) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  /** Databases from before lanes: same rows, without the CHECK that only knew six statuses, plus the new columns. */
  #rebuildWorkRuns() {
    const existing = this.#db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'work_runs'").get() as
      | { sql: string }
      | undefined;
    if (!existing?.sql.includes("CHECK")) return;
    const columns = "id, workspace, agent, prompt, thread_id, origin_chat, origin_message_id, status, session_id, summary, plan, created_at, updated_at";
    this.#db.exec(`BEGIN;
ALTER TABLE work_runs RENAME TO work_runs_old;
${workRunsTable}
INSERT INTO work_runs (${columns}) SELECT ${columns} FROM work_runs_old;
DROP TABLE work_runs_old;
COMMIT;`);
  }

  /** Memories written before the index existed. */
  #backfillFts() {
    const missing = this.#db
      .prepare("SELECT id, content, keywords FROM memories WHERE id NOT IN (SELECT rowid FROM memories_fts)")
      .all() as { id: number; content: string; keywords: string | null }[];
    for (const row of missing) this.#index(Number(row.id), `${row.content} ${row.keywords ?? ""}`);
  }

  /** `text` is the content plus its keywords: a memory is found by its synonyms too. */
  #index(id: number, text: string) {
    this.#db.prepare("DELETE FROM memories_fts WHERE rowid = ?").run(id);
    this.#db.prepare("INSERT INTO memories_fts (rowid, tokens) VALUES (?, ?)").run(id, ftsTokens(text));
  }

  close() {
    this.#db.close();
  }

  // MARK: kv

  get(key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  set(key: string, value: string) {
    this.#db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // MARK: people

  /** Rebinding 飞书 keeps GitHub; this sets (or, with undefined, clears) it alone. False = no such person yet. */
  bindGithub(sunnyUid: string, user: GithubUser | undefined): boolean {
    return Number(this.#db.prepare("UPDATE people SET github_id = ?, github_login = ? WHERE sunny_uid = ?").run(user?.id ?? null, user?.login ?? null, sunnyUid).changes) > 0;
  }

  /** By id — logins get renamed; a stale cached login is refreshed on the way. */
  personByGithub(user: GithubUser): Person | undefined {
    const row = this.#db.prepare("SELECT * FROM people WHERE github_id = ? ORDER BY at DESC LIMIT 1").get(user.id) as PersonRow | undefined;
    if (row && user.login && row.github_login !== user.login) {
      this.#db.prepare("UPDATE people SET github_login = ? WHERE github_id = ?").run(user.login, user.id);
      row.github_login = user.login;
    }
    return row && toPerson(row);
  }

  /** The Sunny name is a cache; refreshed when someone looks. */
  renamePerson(sunnyUid: string, name: string) {
    this.#db.prepare("UPDATE people SET name = ? WHERE sunny_uid = ?").run(name, sunnyUid);
  }

  bindPerson(person: Omit<Person, "at" | "github">, at = Date.now()) {
    this.#db
      .prepare(
        `INSERT INTO people (sunny_uid, lark_open_id, name, source, at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(sunny_uid) DO UPDATE SET lark_open_id = excluded.lark_open_id, name = excluded.name, source = excluded.source, at = excluded.at`,
      )
      .run(person.sunnyUid, person.larkOpenId, person.name, person.source, at);
  }

  unbindPerson(sunnyUid: string): boolean {
    return Number(this.#db.prepare("DELETE FROM people WHERE sunny_uid = ?").run(sunnyUid).changes) > 0;
  }

  personBySunny(sunnyUid: string): Person | undefined {
    const row = this.#db.prepare("SELECT * FROM people WHERE sunny_uid = ?").get(sunnyUid) as PersonRow | undefined;
    return row && toPerson(row);
  }

  /** Newest binding wins when two Sunny accounts point at one 飞书 user. */
  personByLark(larkOpenId: string): Person | undefined {
    const row = this.#db.prepare("SELECT * FROM people WHERE lark_open_id = ? ORDER BY at DESC LIMIT 1").get(larkOpenId) as PersonRow | undefined;
    return row && toPerson(row);
  }

  people(): Person[] {
    return (this.#db.prepare("SELECT * FROM people ORDER BY at").all() as PersonRow[]).map(toPerson);
  }

  // MARK: memories

  /** `keywords`: synonyms and related words the extractor wrote (闪退 → 崩溃 crash), searchable but never shown. */
  addMemory(scope: MemoryScope, content: string, sourceChat: string, at = Date.now(), keywords = ""): number {
    const result = this.#db
      .prepare(
        "INSERT INTO memories (visibility, subject_id, group_id, content, source_chat, created_at, keywords) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(scope.visibility, scope.subjectId, scope.groupId, content, sourceChat, at, keywords);
    const id = Number(result.lastInsertRowid);
    this.#index(id, `${content} ${keywords}`);
    return id;
  }

  /** A memory restated: new wording, and fresh again. Its visibility never changes here; no new keywords keeps the old ones. */
  updateMemory(id: number, content: string, at = Date.now(), keywords?: string) {
    this.#db.prepare("UPDATE memories SET content = ?, created_at = ?, keywords = COALESCE(?, keywords) WHERE id = ?").run(content, at, keywords ?? null, id);
    const row = this.#db.prepare("SELECT keywords FROM memories WHERE id = ?").get(id) as { keywords: string | null } | undefined;
    this.#index(id, `${content} ${row?.keywords ?? ""}`);
  }

  deleteMemory(id: number) {
    this.#db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    this.#db.prepare("DELETE FROM memories_fts WHERE rowid = ?").run(id);
  }

  /** Deletes every memory `test` rejects (startup hygiene, memory/hygiene.ts); returns what went. */
  purgeMemories(test: (content: string) => string | undefined): { id: number; content: string; reason: string }[] {
    const rows = this.#db.prepare("SELECT id, content FROM memories").all() as { id: number; content: string }[];
    const gone = rows.flatMap((row) => {
      const reason = test(String(row.content));
      return reason ? [{ id: Number(row.id), content: String(row.content), reason }] : [];
    });
    for (const { id } of gone) this.deleteMemory(id);
    return gone;
  }

  // MARK: owner's view of memory — every visibility, never shown outside the owner DM

  memory(id: number): Memory | undefined {
    const row = this.#db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Record<string, SQLInputValue> | undefined;
    return row ? toMemory(row) : undefined;
  }

  /** Literal search over all memories, newest first: FTS bigrams, then a substring for short words. */
  searchMemories(query: string, limit: number): Memory[] {
    const match = ftsQuery(query);
    const hits = match
      ? (this.#db
          .prepare(
            `SELECT memories.* FROM memories_fts JOIN memories ON memories.id = memories_fts.rowid WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT ?`,
          )
          .all(match, limit) as Record<string, SQLInputValue>[])
      : [];
    const like = this.#db.prepare("SELECT * FROM memories WHERE content LIKE ? ORDER BY created_at DESC LIMIT ?").all(`%${query}%`, limit) as Record<string, SQLInputValue>[];
    const seen = new Set<number>();
    return [...like, ...hits].map(toMemory).filter((memory) => !seen.has(memory.id) && Boolean(seen.add(memory.id))).slice(0, limit);
  }

  /** What one chat taught: memories whose source is `sourceChat` (`group:280`), newest first. */
  memoriesFrom(sourceChat: string, limit: number): Memory[] {
    return (this.#db.prepare("SELECT * FROM memories WHERE source_chat = ? ORDER BY created_at DESC LIMIT ?").all(sourceChat, limit) as Record<string, SQLInputValue>[]).map(toMemory);
  }

  memoryCounts(): { sourceChat: string; visibility: Visibility; count: number }[] {
    return (
      this.#db.prepare("SELECT source_chat, visibility, COUNT(*) AS count FROM memories GROUP BY 1, 2 ORDER BY 3 DESC").all() as Record<string, SQLInputValue>[]
    ).map((row) => ({ sourceChat: String(row.source_chat), visibility: row.visibility as Visibility, count: Number(row.count) }));
  }

  // MARK: wishes

  addWish(wish: Pick<Wish, "content" | "whoId" | "whoName" | "sourceChat">, at = Date.now()): number {
    const result = this.#db
      .prepare("INSERT INTO wishes (content, who_id, who_name, source_chat, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(wish.content, wish.whoId, wish.whoName, wish.sourceChat, at);
    return Number(result.lastInsertRowid);
  }

  wishes(status: Wish["status"] = "open", limit = 50): Wish[] {
    return (this.#db.prepare("SELECT * FROM wishes WHERE status = ? ORDER BY id LIMIT ?").all(status, limit) as Record<string, SQLInputValue>[]).map((row) => ({
      id: Number(row.id),
      content: String(row.content),
      whoId: String(row.who_id),
      whoName: String(row.who_name),
      sourceChat: String(row.source_chat),
      status: row.status as Wish["status"],
      createdAt: Number(row.created_at),
    }));
  }

  /** Closes an open wish; false when there is no such open one. */
  resolveWish(id: number, status: "done" | "dropped", at = Date.now()): boolean {
    return Number(this.#db.prepare("UPDATE wishes SET status = ?, resolved_at = ? WHERE id = ? AND status = 'open'").run(status, at, id).changes) > 0;
  }

  /**
   * Memories visible in `scene`, best first, at most `perScope` per visibility:
   * what is about the current speaker, then what `query` mentions, then the freshest.
   * `group` memories decay with age (half-life), everything else keeps its weight.
   * `maxChars` > 0 also caps the whole block (roughly, counting a line's label too): the prompt
   * pays for every memory on every turn, so a busy store must not quietly grow the bill.
   * Visibility is filtered in SQL before anything is ranked.
   */
  recall(scene: Scene, perScope: number, groupHalfLifeDays: number, now = Date.now(), query = "", maxChars = 0): Memory[] {
    const speaker = scene.kind === "group" ? scene.speakerId : scene.userId;
    const { relevant, recent } = this.#rank(scene, query, groupHalfLifeDays, now);
    const aboutSpeaker = recent.filter((memory) => memory.visibility === "person" && memory.subjectId === speaker);
    const seen = new Set<number>();
    const taken = new Map<Visibility, number>();
    const picked = [...aboutSpeaker, ...relevant, ...recent].filter((memory) => {
      if (seen.has(memory.id)) return false;
      seen.add(memory.id);
      const count = taken.get(memory.visibility) ?? 0;
      if (count >= perScope) return false;
      taken.set(memory.visibility, count + 1);
      return true;
    });
    const result: Memory[] = [];
    let chars = 0;
    for (const memory of picked) {
      const cost = memory.content.length + 24;
      if (maxChars > 0 && result.length > 0 && chars + cost > maxChars) break;
      result.push(memory);
      chars += cost;
    }
    if (result.length > 0) {
      this.#db
        .prepare(`UPDATE memories SET last_recalled_at = ? WHERE id IN (${result.map(() => "?").join(", ")})`)
        .run(now, ...result.map((memory) => memory.id));
    }
    return result;
  }

  /** Visible memories that `query` mentions — the candidates a new fact may update or replace. */
  related(scene: Scene, query: string, limit: number, groupHalfLifeDays: number, now = Date.now()): Memory[] {
    return this.#rank(scene, query, groupHalfLifeDays, now).relevant.slice(0, limit);
  }

  /**
   * shortcut: literal bigrams over content + the extractor's keywords (闪退 → 崩溃 crash); a
   * paraphrase no keyword covers is still missed. Vectors need a real Chinese retrieval model:
   * macOS NaturalLanguage was measured on the live memories and ranked worse than this (2026-11-08).
   */
  #rank(scene: Scene, query: string, groupHalfLifeDays: number, now: number): { relevant: Memory[]; recent: Memory[] } {
    const where = recallWhere(scene);
    const decay = (memory: Memory) =>
      memory.visibility === "group" ? Math.pow(0.5, (now - memory.createdAt) / dayMs / groupHalfLifeDays) : 1;
    const alive = (memory: Memory) => memory.weight * decay(memory) >= 0.05;
    const rows = this.#db
      .prepare(`SELECT * FROM memories WHERE ${where.sql} ORDER BY created_at DESC LIMIT 500`)
      .all(...where.params) as Record<string, SQLInputValue>[];
    const recent = rows
      .map(toMemory)
      .filter(alive)
      .map((memory) => ({ memory, score: memory.weight * decay(memory) }))
      .sort((a, b) => b.score - a.score)
      .map(({ memory }) => memory);
    const match = ftsQuery(query);
    if (!match) return { relevant: [], recent };
    const hits = this.#db
      .prepare(
        `SELECT memories.*, bm25(memories_fts) AS rank FROM memories_fts JOIN memories ON memories.id = memories_fts.rowid
         WHERE memories_fts MATCH ? AND ${where.sql} ORDER BY rank LIMIT 50`,
      )
      .all(match, ...where.params) as Record<string, SQLInputValue>[];
    const relevant = hits
      .map((row) => ({ memory: toMemory(row), rank: Number(row.rank) }))
      .filter(({ memory }) => alive(memory))
      // bm25 is negative, better is lower; decay still pushes stale group news down.
      .map(({ memory, rank }) => ({ memory, score: -rank * memory.weight * decay(memory) }))
      .sort((a, b) => b.score - a.score)
      .map(({ memory }) => memory);
    return { relevant, recent };
  }

  /** "别记这个": drop what was extracted from a chat since `since`. */
  forgetRecent(sourceChat: string, since: number): number {
    const ids = (
      this.#db.prepare("SELECT id FROM memories WHERE source_chat = ? AND created_at >= ?").all(sourceChat, since) as { id: number }[]
    ).map((row) => Number(row.id));
    for (const id of ids) this.deleteMemory(id);
    return ids.length;
  }

  /** "你记得我什么": person + private memories about one user. */
  aboutUser(userId: string): Memory[] {
    return (
      this.#db
        .prepare(
          "SELECT * FROM memories WHERE visibility IN ('person', 'private') AND subject_id = ? ORDER BY created_at DESC LIMIT 50",
        )
        .all(userId) as Record<string, SQLInputValue>[]
    ).map(toMemory);
  }

  // MARK: chat log

  appendChat(chat: string, line: ChatLine): number {
    const result = this.#db
      .prepare(
        "INSERT INTO chat_log (chat, speaker_id, speaker_name, is_self, text, at, message_id, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(chat, line.speakerId, line.speakerName, line.isSelf ? 1 : 0, line.text, line.at, line.messageId ?? null, line.replyTo ?? null);
    this.#db
      .prepare(
        "DELETE FROM chat_log WHERE chat = ? AND id NOT IN (SELECT id FROM chat_log WHERE chat = ? ORDER BY at DESC LIMIT ?)",
      )
      .run(chat, chat, chatLogKeep);
    return Number(result.lastInsertRowid);
  }

  /** Oldest first, ready to be replayed into a prompt. */
  recentChat(chat: string, limit: number): LoggedLine[] {
    const rows = this.#db
      .prepare("SELECT * FROM chat_log WHERE chat = ? ORDER BY at DESC, id DESC LIMIT ?")
      .all(chat, limit) as Record<string, SQLInputValue>[];
    return rows.reverse().map(toLine);
  }

  /** One tool call, as the model made it: args and result are clipped — this is a lead, not the payload. */
  addToolCall(call: { chat: string; messageId?: string; tool: string; args: string; result: string; ok: boolean; ms: number; at?: number }): number {
    const result = this.#db
      .prepare("INSERT INTO tool_calls (chat, message_id, tool, args, result, ok, ms, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(call.chat, call.messageId ?? null, call.tool, call.args.slice(0, 1000), call.result.slice(0, 2000), call.ok ? 1 : 0, Math.round(call.ms), call.at ?? Date.now());
    return Number(result.lastInsertRowid);
  }

  /** Newest first; `chat` narrows to one conversation (`dm:10001`), absent means every chat. */
  toolCalls(limit = 20, chat?: string): { id: number; chat: string; messageId: string | null; tool: string; args: string; result: string; ok: boolean; ms: number; at: number }[] {
    const rows = (chat
      ? this.#db.prepare("SELECT * FROM tool_calls WHERE chat = ? ORDER BY id DESC LIMIT ?").all(chat, limit)
      : this.#db.prepare("SELECT * FROM tool_calls ORDER BY id DESC LIMIT ?").all(limit)) as Record<string, SQLInputValue>[];
    return rows.map((row) => ({
      id: Number(row.id),
      chat: String(row.chat),
      messageId: text(row.message_id),
      tool: String(row.tool),
      args: String(row.args),
      result: String(row.result),
      ok: row.ok === 1,
      ms: Number(row.ms),
      at: Number(row.at),
    }));
  }

  chatLine(chat: string, messageId: string): LoggedLine | undefined {
    const row = this.#db.prepare("SELECT * FROM chat_log WHERE chat = ? AND message_id = ? LIMIT 1").get(chat, messageId) as Record<string, SQLInputValue> | undefined;
    return row ? toLine(row) : undefined;
  }

  /** The last `limit` lines of `chat` sent in [from, to], oldest first: a past discussion, however busy the chat has been since. */
  chatBetween(chat: string, from: number, to: number, limit: number): LoggedLine[] {
    const rows = this.#db
      .prepare("SELECT * FROM chat_log WHERE chat = ? AND at BETWEEN ? AND ? ORDER BY at DESC, id DESC LIMIT ?")
      .all(chat, from, to, limit) as Record<string, SQLInputValue>[];
    return rows.reverse().map(toLine);
  }

  /** Lines logged after `afterId`, oldest first: the next extraction window. */
  chatAfter(chat: string, afterId: number, limit: number): LoggedLine[] {
    return (
      this.#db.prepare("SELECT * FROM chat_log WHERE chat = ? AND id > ? ORDER BY id LIMIT ?").all(chat, afterId, limit) as Record<
        string,
        SQLInputValue
      >[]
    ).map(toLine);
  }

  latestChatId(chat: string): number {
    return Number((this.#db.prepare("SELECT MAX(id) AS id FROM chat_log WHERE chat = ?").get(chat) as { id: number | null }).id ?? 0);
  }

  /** When the fish last spoke in `chat`, and when anyone else did. */
  chatActivity(chat: string): { lastSelf: number; lastOther: number; selfSince: (since: number) => number } {
    const last = (isSelf: number) =>
      Number(
        (this.#db.prepare("SELECT MAX(at) AS at FROM chat_log WHERE chat = ? AND is_self = ?").get(chat, isSelf) as {
          at: number | null;
        }).at ?? 0,
      );
    return {
      lastSelf: last(1),
      lastOther: last(0),
      selfSince: (since) =>
        Number(
          (this.#db
            .prepare("SELECT COUNT(*) AS n FROM chat_log WHERE chat = ? AND is_self = 1 AND at >= ?")
            .get(chat, since) as { n: number }).n,
        ),
    };
  }

  // MARK: secretary

  addCandidate(candidate: Omit<Candidate, "id" | "status" | "createdAt">, at = Date.now()): number {
    const result = this.#db
      .prepare(
        `INSERT INTO candidates (kind, title, detail, platforms, priority, quote, source_chat, source_message_id,
           reporter_id, reporter_name, duplicate_of, attachments, assignees, related, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        candidate.kind,
        candidate.title,
        candidate.detail,
        JSON.stringify(candidate.platforms),
        candidate.priority,
        candidate.quote,
        candidate.sourceChat,
        candidate.sourceMessageId,
        candidate.reporterId,
        candidate.reporterName,
        candidate.duplicateOf,
        JSON.stringify(candidate.attachments),
        JSON.stringify(candidate.assignees),
        JSON.stringify(candidate.related),
        at,
      );
    return Number(result.lastInsertRowid);
  }

  candidate(id: number): Candidate | undefined {
    const row = this.#db.prepare("SELECT * FROM candidates WHERE id = ?").get(id) as Record<string, SQLInputValue> | undefined;
    return row ? toCandidate(row) : undefined;
  }

  latestPendingCandidate(): Candidate | undefined {
    const row = this.#db
      .prepare("SELECT * FROM candidates WHERE status = 'pending' ORDER BY id DESC LIMIT 1")
      .get() as Record<string, SQLInputValue> | undefined;
    return row ? toCandidate(row) : undefined;
  }

  pendingCandidates(): Candidate[] {
    return (
      this.#db.prepare("SELECT * FROM candidates WHERE status = 'pending' ORDER BY id").all() as Record<string, SQLInputValue>[]
    ).map(toCandidate);
  }

  candidatesSince(since: number): Candidate[] {
    return (
      this.#db.prepare("SELECT * FROM candidates WHERE created_at >= ? ORDER BY id").all(since) as Record<
        string,
        SQLInputValue
      >[]
    ).map(toCandidate);
  }

  /** The owner's edits to a pending card before it is written (「P0」「指派人 张三」「改成需求」). */
  updateCandidate(id: number, patch: Partial<Pick<Candidate, "kind" | "title" | "priority" | "platforms" | "assignees" | "duplicateOf" | "related">>) {
    const card = this.candidate(id);
    if (!card) return;
    const next = { ...card, ...patch };
    this.#db
      .prepare("UPDATE candidates SET kind = ?, title = ?, priority = ?, platforms = ?, assignees = ?, duplicate_of = ?, related = ? WHERE id = ?")
      .run(next.kind, next.title, next.priority, JSON.stringify(next.platforms), JSON.stringify(next.assignees), next.duplicateOf, JSON.stringify(next.related), id);
  }

  resolveCandidate(id: number, status: Candidate["status"], at = Date.now()) {
    this.#db.prepare("UPDATE candidates SET status = ?, resolved_at = ? WHERE id = ?").run(status, at, id);
  }

  /** The source message was already turned into a candidate or a record. */
  isCaptured(sourceMessageId: string): boolean {
    return (
      this.#db.prepare("SELECT 1 FROM candidates WHERE source_message_id = ? LIMIT 1").get(sourceMessageId) !== undefined ||
      this.#db.prepare("SELECT 1 FROM work_items WHERE source_message_id = ? LIMIT 1").get(sourceMessageId) !== undefined
    );
  }

  addWorkItem(item: WorkItem) {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO work_items (public_id, record_id, kind, title, source_chat, source_message_id, reporter_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(item.publicId, item.recordId, item.kind, item.title, item.sourceChat, item.sourceMessageId, item.reporterId, item.createdAt);
  }

  workItemsSince(since: number): WorkItem[] {
    return (
      this.#db.prepare("SELECT * FROM work_items WHERE created_at >= ? ORDER BY created_at").all(since) as Record<
        string,
        SQLInputValue
      >[]
    ).map((row) => ({
      publicId: String(row.public_id),
      recordId: String(row.record_id),
      kind: row.kind as WorkKind,
      title: String(row.title),
      sourceChat: String(row.source_chat),
      sourceMessageId: String(row.source_message_id),
      reporterId: String(row.reporter_id),
      createdAt: Number(row.created_at),
    }));
  }

  workItemByPublicId(publicId: string): WorkItem | undefined {
    const row = this.#db.prepare("SELECT * FROM work_items WHERE public_id = ?").get(publicId) as
      | Record<string, SQLInputValue>
      | undefined;
    return row
      ? {
          publicId: String(row.public_id),
          recordId: String(row.record_id),
          kind: row.kind as WorkKind,
          title: String(row.title),
          sourceChat: String(row.source_chat),
          sourceMessageId: String(row.source_message_id),
          reporterId: String(row.reporter_id),
          createdAt: Number(row.created_at),
        }
      : undefined;
  }

  // MARK: work runs

  /** A new run starts `queued`; the pool names its agent when it finds a route. */
  addRun(
    run: Pick<WorkRun, "workspace" | "prompt" | "threadId" | "originChat" | "originMessageId"> & Partial<Pick<WorkRun, "agent" | "lane" | "priority">>,
    at = Date.now(),
  ): number {
    const result = this.#db
      .prepare(
        `INSERT INTO work_runs (workspace, agent, prompt, thread_id, origin_chat, origin_message_id, status, lane, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      )
      .run(run.workspace, run.agent ?? "", run.prompt, run.threadId, run.originChat, run.originMessageId, run.lane ?? "heavy", run.priority ?? 0, at, at);
    return Number(result.lastInsertRowid);
  }

  updateRun(
    id: number,
    patch: Partial<Omit<WorkRun, "id" | "createdAt" | "updatedAt" | "workspace" | "threadId" | "originChat" | "originMessageId">>,
    at = Date.now(),
  ) {
    const columns: Record<string, string> = {
      status: "status", sessionId: "session_id", summary: "summary", plan: "plan", agent: "agent", prompt: "prompt", lane: "lane",
      priority: "priority", tried: "tried", routeNote: "route_note", note: "note", revisions: "revisions", seconds: "seconds", cost: "cost",
    };
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    this.#db
      .prepare(`UPDATE work_runs SET ${entries.map(([key]) => `${columns[key]} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .run(...entries.map(([, value]) => (Array.isArray(value) ? value.join(",") : (value as SQLInputValue))), at, id);
  }

  workRun(id: number): WorkRun | undefined {
    const row = this.#db.prepare("SELECT * FROM work_runs WHERE id = ?").get(id) as Record<string, SQLInputValue> | undefined;
    return row ? toRun(row) : undefined;
  }

  runsWithStatus(statuses: RunStatus[]): WorkRun[] {
    return (
      this.#db
        .prepare(`SELECT * FROM work_runs WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY id`)
        .all(...statuses) as Record<string, SQLInputValue>[]
    ).map(toRun);
  }

  runsForThread(threadId: string, limit: number): WorkRun[] {
    return (
      this.#db.prepare("SELECT * FROM work_runs WHERE thread_id = ? ORDER BY id DESC LIMIT ?").all(threadId, limit) as Record<
        string,
        SQLInputValue
      >[]
    ).map(toRun);
  }

  runStats(since: number): RunStats[] {
    return (
      this.#db
        .prepare(
          `SELECT agent, lane, COUNT(*) AS runs,
                  SUM(status IN ('review', 'approved', 'done')) AS ok, SUM(status = 'failed') AS failed,
                  SUM(seconds) AS seconds, SUM(COALESCE(cost, 0)) AS cost, SUM(revisions) AS revisions
           FROM work_runs WHERE created_at >= ? AND agent != '' GROUP BY agent, lane ORDER BY lane, runs DESC`,
        )
        .all(since) as Record<string, SQLInputValue>[]
    ).map((row) => ({
      agent: String(row.agent), lane: String(row.lane), runs: Number(row.runs), ok: Number(row.ok), failed: Number(row.failed),
      seconds: Number(row.seconds), cost: Number(row.cost), revisions: Number(row.revisions),
    }));
  }

  // MARK: github

  /** True the first time `key` is seen; every later call is false. */
  markGithubEvent(key: string, at = Date.now()): boolean {
    return Number(this.#db.prepare("INSERT OR IGNORE INTO github_events (key, at) VALUES (?, ?)").run(key, at).changes) > 0;
  }

  // MARK: threads

  /** Fold a message into a Thread. Re-attaching the same message is a no-op. */
  attachThreadEvent(event: ThreadEvent) {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO thread_events (thread_id, message_id, chat, speaker_id, speaker_name, text, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(event.threadId, event.messageId, event.chat, event.speakerId, event.speakerName, event.text, event.at);
  }

  /**
   * Remember which Thread a message belongs to, without adding it to the transcript.
   * Used for the report that produced a record, so replying to it lands on the Thread.
   */
  linkThreadMessage(threadId: string, messageId: string, chat: string, at = Date.now()) {
    this.attachThreadEvent({ threadId, messageId, chat, speakerId: "", speakerName: "", text: "", at });
  }

  /** The newest message linked to a Thread in `chat` without joining its transcript (a card or question the fish posted). */
  lastThreadLink(chat: string): { threadId: string; messageId: string; at: number } | undefined {
    const row = this.#db
      .prepare("SELECT thread_id, message_id, at FROM thread_events WHERE chat = ? AND speaker_id = '' ORDER BY id DESC LIMIT 1")
      .get(chat) as { thread_id: string; message_id: string; at: number } | undefined;
    return row ? { threadId: row.thread_id, messageId: row.message_id, at: Number(row.at) } : undefined;
  }

  /** The Thread a quoted message belongs to, if any. */
  threadForMessage(messageId: string): string | undefined {
    const row = this.#db
      .prepare("SELECT thread_id FROM thread_events WHERE message_id = ? ORDER BY id DESC LIMIT 1")
      .get(messageId) as { thread_id: string } | undefined;
    return row?.thread_id;
  }

  /** Oldest first, ready to be replayed into a prompt. */
  recentThreadEvents(threadId: string, limit: number): ThreadEvent[] {
    const rows = this.#db
      .prepare("SELECT * FROM thread_events WHERE thread_id = ? ORDER BY id DESC LIMIT ?")
      .all(threadId, limit) as Record<string, SQLInputValue>[];
    return rows.reverse().map((row) => ({
      threadId: String(row.thread_id),
      messageId: String(row.message_id),
      chat: String(row.chat),
      speakerId: String(row.speaker_id),
      speakerName: String(row.speaker_name),
      text: String(row.text),
      at: Number(row.at),
    }));
  }

  /** Threads that saw a real message (not just a link) since `since`. */
  threadsTouchedSince(since: number): string[] {
    return (
      this.#db
        .prepare("SELECT thread_id, MAX(at) AS at FROM thread_events WHERE at >= ? AND text != '' GROUP BY thread_id ORDER BY at")
        .all(since) as { thread_id: string }[]
    ).map((row) => row.thread_id);
  }
}

const text = (value: SQLInputValue | undefined) => (value === null || value === undefined ? null : String(value));

function toMemory(row: Record<string, SQLInputValue>): Memory {
  return {
    id: Number(row.id),
    visibility: row.visibility as Visibility,
    subjectId: text(row.subject_id),
    groupId: text(row.group_id),
    content: String(row.content),
    weight: Number(row.weight),
    createdAt: Number(row.created_at),
  };
}

function toLine(row: Record<string, SQLInputValue>): LoggedLine {
  return {
    id: Number(row.id),
    speakerId: String(row.speaker_id),
    speakerName: String(row.speaker_name),
    isSelf: row.is_self === 1,
    text: String(row.text),
    at: Number(row.at),
    ...(row.message_id ? { messageId: String(row.message_id) } : {}),
    ...(row.reply_to ? { replyTo: String(row.reply_to) } : {}),
  };
}

function toRun(row: Record<string, SQLInputValue>): WorkRun {
  return {
    id: Number(row.id),
    workspace: String(row.workspace),
    agent: String(row.agent),
    prompt: String(row.prompt),
    threadId: text(row.thread_id),
    originChat: String(row.origin_chat),
    originMessageId: text(row.origin_message_id),
    status: row.status as RunStatus,
    sessionId: text(row.session_id),
    summary: String(row.summary),
    plan: String(row.plan),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lane: row.lane as WorkRun["lane"],
    priority: Number(row.priority),
    tried: String(row.tried).split(",").filter(Boolean),
    routeNote: String(row.route_note),
    note: String(row.note),
    revisions: Number(row.revisions),
    seconds: Number(row.seconds),
    cost: row.cost === null ? null : Number(row.cost),
  };
}

const cjk = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Text → FTS tokens: Chinese runs become overlapping bigrams (a lone character stays a
 * unigram), Latin words and numbers stay whole and lowercase. `闪退了 iOS17` → `闪退 退了 ios17`.
 */
export function ftsTokens(text: string): string {
  const tokens: string[] = [];
  for (const run of text.toLowerCase().match(/[\u3400-\u9fff\uf900-\ufaff]+|[a-z0-9]+/g) ?? []) {
    if (!cjk.test(run)) tokens.push(run);
    else if (run.length === 1) tokens.push(run);
    else for (let index = 0; index + 1 < run.length; index++) tokens.push(run.slice(index, index + 2));
  }
  return tokens.join(" ");
}

/** A MATCH expression that ORs the query's tokens; undefined when there is nothing to match. */
function ftsQuery(query: string): string | undefined {
  const tokens = [...new Set(ftsTokens(query).split(" ").filter((token) => token.length > 1 || cjk.test(token)))].slice(0, 48);
  return tokens.length > 0 ? tokens.map((token) => `"${token}"`).join(" OR ") : undefined;
}

function toCandidate(row: Record<string, SQLInputValue>): Candidate {
  return {
    id: Number(row.id),
    kind: row.kind as WorkKind,
    title: String(row.title),
    detail: String(row.detail),
    platforms: JSON.parse(String(row.platforms)) as Platform[],
    priority: String(row.priority),
    quote: String(row.quote),
    sourceChat: String(row.source_chat),
    sourceMessageId: String(row.source_message_id),
    reporterId: String(row.reporter_id),
    reporterName: String(row.reporter_name),
    duplicateOf: text(row.duplicate_of),
    attachments: row.attachments ? (JSON.parse(String(row.attachments)) as ReportFile[]) : [],
    assignees: row.assignees ? (JSON.parse(String(row.assignees)) as Candidate["assignees"]) : {},
    related: row.related ? (JSON.parse(String(row.related)) as string[]) : [],
    status: row.status as Candidate["status"],
    createdAt: Number(row.created_at),
  };
}
