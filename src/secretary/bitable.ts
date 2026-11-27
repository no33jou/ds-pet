import { execFile } from "node:child_process";
import type { Config, Platform, TableConfig, WorkKind } from "../config.ts";
import { logger } from "../log.ts";

const log = logger("bitable");

/** Runs `lark-cli` with the given args and resolves its stdout. Injected so tests never shell out. */
export type LarkRunner = (args: string[]) => Promise<string>;

export const larkCli: LarkRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile("lark-cli", args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`lark-cli ${args[1]} failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
  });

export type RecordRef = {
  recordId: string;
  publicId: string;
  title: string;
  status: string;
  detail: string;
  priority: string;
  /** Mapped back from the table's platform labels; unknown labels are dropped. */
  platforms: Platform[];
  /** User fields (指派人 / 开发 / 提交人 / verifierFields) → who is in them. */
  people: Record<string, { id: string; name: string }[]>;
};

export type LarkUser = { openId: string; name: string; department: string };

const pageSize = 200;

/** Placeholder ids returned in dry-run mode, where nothing is written. */
export const dryRunRecordId = "dry-run";

/**
 * Sunny Base (bug / todo tables) through the owner's `lark-cli` login, the same Base and
 * auth team-tools uses. With `dryRun` every write carries `--dry-run` and only prints.
 */
export class LarkBase {
  #config: Config["secretary"];
  #run: LarkRunner;

  constructor(config: Config["secretary"], run: LarkRunner = larkCli) {
    this.#config = config;
    this.#run = run;
  }

  table(kind: WorkKind): TableConfig {
    return this.#config.base[kind];
  }

  #common(kind: WorkKind) {
    return ["--base-token", this.#config.base.token, "--table-id", this.table(kind).tableId, "--as", this.#config.larkIdentity];
  }

  async create(kind: WorkKind, fields: Record<string, unknown>): Promise<RecordRef> {
    const args = ["base", "+record-batch-create", ...this.#common(kind), "--format", "json"];
    args.push("--json", JSON.stringify({ create_records: [fields] }));
    if (this.#config.dryRun) {
      log.info("dry-run create", { kind, request: await this.#run([...args, "--dry-run"]) });
      return {
        recordId: dryRunRecordId,
        publicId: `${kind === "bug" ? "SPB" : "SPT"}-DRY`,
        title: "",
        status: "",
        detail: "",
        priority: "",
        platforms: [],
        people: {},
      };
    }
    const recordId = firstRecordId(await this.#run(args));
    if (!recordId) throw new Error("record-batch-create returned no record id");
    // ID is an auto_number the server assigns; read it back for the public "SPB-0123".
    const [created] = await this.get(kind, [recordId]);
    return created ?? { recordId, publicId: recordId, title: "", status: "", detail: "", priority: "", platforms: [], people: {} };
  }

  async get(kind: WorkKind, recordIds: string[]): Promise<RecordRef[]> {
    const table = this.table(kind);
    const args = ["base", "+record-get", ...this.#common(kind), "--format", "json"];
    for (const id of recordIds) args.push("--record-id", id);
    for (const field of this.#projection(table)) args.push("--field-id", field);
    return parseMatrix(await this.#run(args), table);
  }

  /**
   * The read behind `lark_query`: a keyword over the title (and 描述 where the table has one),
   * narrowed by platform and status on the server. One page; the caller says how many it wants.
   */
  async find(kind: WorkKind, query: { keyword?: string; platforms?: Platform[]; states?: string[]; limit?: number }): Promise<RecordRef[]> {
    const table = this.table(kind);
    const labels = (query.platforms ?? []).map((platform) => table.platforms[platform]).filter((label): label is string => Boolean(label));
    // A platform this table has no option for matches nothing; naming a missing option fails the whole request.
    if (query.platforms?.length && labels.length === 0) return [];
    const conditions = [
      ...(query.states?.length ? [[table.statusField, "intersects", query.states]] : []),
      ...(labels.length ? [[table.platformField, "intersects", labels]] : []),
    ];
    const args = ["base", query.keyword ? "+record-search" : "+record-list", ...this.#common(kind), "--format", "json", "--limit", String(query.limit ?? 50)];
    if (query.keyword) {
      args.push("--keyword", query.keyword.slice(0, 50));
      for (const field of [table.titleField, ...(table.detailField ? [table.detailField] : [])]) args.push("--search-field", field);
    }
    if (conditions.length > 0) args.push("--filter-json", JSON.stringify({ logic: "and", conditions }));
    for (const field of this.#projection(table)) args.push("--field-id", field);
    return parseMatrix(await this.#run(args), table);
  }

  /** "SPB-0123" → its record, open or not. The ID column filters by number, not by its formatted text. */
  async byPublicId(publicId: string): Promise<{ kind: WorkKind; record: RecordRef } | undefined> {
    const match = /^(SP[BT])-0*(\d+)$/.exec(publicId);
    if (!match) return undefined;
    const kind: WorkKind = match[1] === "SPT" ? "todo" : "bug";
    const table = this.table(kind);
    const filter = { logic: "and", conditions: [["ID", "==", Number(match[2])]] };
    const args = ["base", "+record-list", ...this.#common(kind), "--format", "json", "--limit", "1"];
    args.push("--filter-json", JSON.stringify(filter));
    for (const field of this.#projection(table)) args.push("--field-id", field);
    const [record] = parseMatrix(await this.#run(args), table);
    return record ? { kind, record } : undefined;
  }

  #projection(table: TableConfig) {
    return [
      "ID",
      table.titleField,
      table.statusField,
      ...(table.detailField ? [table.detailField] : []),
      ...(table.priorityField ? [table.priorityField] : []),
      ...(table.platformField ? [table.platformField] : []),
      ...peopleFields(table),
    ];
  }

  /**
   * Records still open and assigned to one person — 「我的任务」. Filtered server-side: the
   * tables are a couple hundred rows now and will keep growing.
   */
  async assignedTo(
    kind: WorkKind,
    openId: string,
    options: { states?: string[]; limit?: number } = {},
  ): Promise<RecordRef[]> {
    const table = this.table(kind);
    if (!table.assigneeField) return [];
    const conditions = [
      [table.assigneeField, "intersects", [openId]],
      [table.statusField, "intersects", options.states ?? table.activeStates],
    ];
    const args = ["base", "+record-list", ...this.#common(kind), "--format", "json", "--limit", String(options.limit ?? 100)];
    args.push("--filter-json", JSON.stringify({ logic: "and", conditions }));
    for (const field of this.#projection(table)) args.push("--field-id", field);
    return parseMatrix(await this.#run(args), table);
  }

  /**
   * Every record in these states: the 看板, and what a new report is checked against. Filtered on
   * the server and read page by page (200 is the most one request returns).
   */
  async listByStates(kind: WorkKind, states: string[], max = 1000): Promise<RecordRef[]> {
    const table = this.table(kind);
    const records: RecordRef[] = [];
    for (let offset = 0; offset < max; offset += pageSize) {
      const args = ["base", "+record-list", ...this.#common(kind), "--format", "json", "--limit", String(pageSize), "--offset", String(offset)];
      args.push("--filter-json", JSON.stringify({ logic: "and", conditions: [[table.statusField, "intersects", states]] }));
      for (const field of this.#projection(table)) args.push("--field-id", field);
      const page = parseMatrix(await this.#run(args), table);
      records.push(...page);
      if (page.length < pageSize) break;
    }
    return records;
  }

  /**
   * Who `lark-cli` is signed in as. Records written with `--as user` are created by this
   * person, so this is the default 提交人 — no extra scopes needed, `auth status` already knows.
   */
  async whoAmI(): Promise<{ openId: string; name: string } | undefined> {
    try {
      const parsed = JSON.parse(await this.#run(["auth", "status"])) as {
        identities?: { user?: { openId?: string; userName?: string } };
      };
      const user = parsed.identities?.user;
      return user?.openId ? { openId: user.openId, name: (user.userName ?? "").trim() } : undefined;
    } catch (error) {
      log.warn("lark-cli auth status failed; 提交人 will be left empty", { error: String(error) });
      return undefined;
    }
  }

  /**
   * Appends one local file to an attachment cell. One file per call: lark-cli's dry-run plan only
   * shows the first of several `--file`s, so multi-file uploads could not be checked before going live.
   */
  async uploadAttachment(kind: WorkKind, recordId: string, field: string, path: string) {
    const args = ["base", "+record-upload-attachment", ...this.#common(kind), "--record-id", recordId, "--field-id", field, "--file", path, "--format", "json"];
    if (this.#config.dryRun) {
      log.info("dry-run upload", { kind, request: await this.#run([...args, "--dry-run"]) });
      return;
    }
    await this.#run(args);
  }

  /** 飞书 users in this tenant matching a name or email. Read-only; needs the `contact:user:search` scope. */
  async searchUser(query: string): Promise<LarkUser[]> {
    const args = ["contact", "+search-user", "--query", query.slice(0, 50), "--exclude-external-users", "--as", "user", "--format", "json"];
    const parsed = JSON.parse(await this.#run(args)) as {
      ok?: boolean;
      error?: { message?: string };
      data?: { users?: { open_id?: string; localized_name?: string; department?: string }[] };
    };
    if (parsed.ok === false) throw new Error(`contact +search-user: ${parsed.error?.message ?? "failed"}`);
    return (parsed.data?.users ?? [])
      .filter((user) => user.open_id)
      .map((user) => ({ openId: user.open_id!, name: (user.localized_name ?? "").trim(), department: user.department ?? "" }));
  }

  async update(kind: WorkKind, recordId: string, fields: Record<string, unknown>) {
    const args = ["base", "+record-batch-update", ...this.#common(kind), "--format", "json"];
    args.push("--json", JSON.stringify({ update_records: { [recordId]: fields } }));
    if (this.#config.dryRun) {
      log.info("dry-run update", { kind, request: await this.#run([...args, "--dry-run"]) });
      return;
    }
    await this.#run(args);
  }
}

type Matrix = { data?: { data?: unknown[][]; fields?: string[]; record_id_list?: string[] } };

/** `+record-search` / `+record-get` JSON: a row matrix plus parallel field names and record ids. */
export function parseMatrix(output: string, table: TableConfig): RecordRef[] {
  const matrix = (JSON.parse(output) as Matrix).data;
  const fields = matrix?.fields ?? [];
  const column = (name: string) => fields.indexOf(name);
  const [idCol, titleCol, statusCol] = [column("ID"), column(table.titleField), column(table.statusField)];
  const detailCol = table.detailField ? column(table.detailField) : -1;
  const priorityCol = table.priorityField ? column(table.priorityField) : -1;
  const platformCol = table.platformField ? column(table.platformField) : -1;
  const peopleCols = peopleFields(table).map((name) => [name, column(name)] as const).filter(([, col]) => col >= 0);
  const byLabel = new Map(Object.entries(table.platforms).map(([platform, label]) => [label, platform as Platform]));
  return (matrix?.data ?? []).map((row, index) => ({
    recordId: matrix?.record_id_list?.[index] ?? "",
    publicId: cell(row[idCol]),
    title: cell(row[titleCol]),
    status: cell(row[statusCol]),
    detail: detailCol >= 0 ? cell(row[detailCol]) : "",
    priority: priorityCol >= 0 ? cell(row[priorityCol]) : "",
    platforms:
      platformCol >= 0
        ? cell(row[platformCol])
            .split(/,\s*/)
            .map((label) => byLabel.get(label))
            .filter((platform): platform is Platform => Boolean(platform))
        : [],
    people: Object.fromEntries(peopleCols.map(([name, col]) => [name, users(row[col])])),
  }));
}

/** User columns read alongside every record, deduped; the projection and the parser must agree. */
function peopleFields(table: TableConfig): string[] {
  const names = [table.assigneeField, table.reporterField, ...(table.verifierFields ?? [])];
  return [...new Set(names.filter((name): name is string => Boolean(name)))];
}

function users(value: unknown): { id: string; name: string }[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => item as { id?: unknown; name?: unknown })
    .filter((item) => typeof item.id === "string")
    .map((item) => ({ id: item.id as string, name: String(item.name ?? "").trim() }));
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(cell).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return cell(object.text ?? object.name ?? object.id ?? "");
  }
  return String(value);
}

/** The create response shape is not documented; take the first record id it contains. */
export function firstRecordId(output: string): string | undefined {
  return /"(rec[A-Za-z0-9]{6,})"/.exec(output)?.[1];
}
