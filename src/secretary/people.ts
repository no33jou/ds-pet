import { logger } from "../log.ts";
import type { GithubUser, Person, Store } from "../memory/store.ts";
import { fallback, type Directory } from "../sunny/directory.ts";
import type { LarkBase, LarkUser } from "./bitable.ts";

const log = logger("people");

/** A name nobody in 飞书 answers to is not searched again for this long. */
const missTtlMs = 7 * 24 * 60 * 60 * 1000;

/**
 * Sunny uid ↔ 飞书 open_id. Learned lazily: the first time someone speaks,
 * their Sunny name is searched in the 飞书 tenant; exactly one same-name hit binds, anything else
 * goes to the owner. Only reads 飞书 — the binding itself lives in memory.db.
 */
export class People {
  #store: Store;
  #base: Pick<LarkBase, "searchUser">;
  #directory: Pick<Directory, "userName" | "userNames">;
  #say: (text: string) => Promise<void>;
  #inflight = new Set<string>();
  /** Choices last shown to the owner, by Sunny uid, for 「绑定 <uid> <序号>」. */
  #choices = new Map<string, LarkUser[]>();
  /** Set once the search fails for want of a scope; told to the owner once, retried after a restart. */
  #searchBroken = false;

  constructor(deps: {
    store: Store;
    base: Pick<LarkBase, "searchUser">;
    directory: Pick<Directory, "userName" | "userNames">;
    say: (text: string) => Promise<void>;
    larkUserMap?: Record<string, string>;
    /** Sunny uid → GitHub login, resolved to its id by `githubUser` (a person needs a 飞书 binding first). */
    githubUserMap?: Record<string, string>;
    /** GitHub login → its stable id (`gh api users/<login>`); undefined = no such user. Without it nothing binds GitHub by name. */
    githubUser?: (login: string) => Promise<GithubUser | undefined>;
    /** Marks the owner's row in 「谁是谁」. */
    ownerUid?: string;
  }) {
    this.#store = deps.store;
    this.#base = deps.base;
    this.#directory = deps.directory;
    this.#say = deps.say;
    // Explicit config always wins over anything learned.
    for (const [sunnyUid, larkOpenId] of Object.entries(deps.larkUserMap ?? {})) {
      const name = this.#store.personBySunny(sunnyUid)?.name ?? "";
      this.#store.bindPerson({ sunnyUid, larkOpenId, name, source: "config" });
    }
    this.#githubUser = deps.githubUser;
    this.#ownerUid = deps.ownerUid;
    this.#githubMap = deps.githubUserMap ?? {};
  }

  #ownerUid: string | undefined;
  #githubUser: ((login: string) => Promise<GithubUser | undefined>) | undefined;
  #githubMap: Record<string, string>;

  /** Startup, after construction: config GitHub logins → ids (config wins), then the owner's own from `gh api user` if still empty. */
  async seedGithub(owner?: GithubUser): Promise<void> {
    for (const [sunnyUid, login] of Object.entries(this.#githubMap)) {
      const user = await this.#githubUser?.(login).catch(() => undefined);
      if (!user) log.warn("githubUserMap: GitHub user not found", { sunnyUid, login });
      else if (!this.#store.bindGithub(sunnyUid, user)) log.warn("githubUserMap: uid has no 飞书 binding yet, skipped", { sunnyUid });
    }
    if (!owner || !this.#ownerUid || this.#store.personBySunny(this.#ownerUid)?.github) return;
    if (this.#store.bindGithub(this.#ownerUid, owner)) log.info("people github bound", { uid: this.#ownerUid, ...owner, source: "gh" });
  }

  /** A PR author → the Sunny person, by id (renames don't break it). */
  byGithub(user: GithubUser): Person | undefined {
    return this.#store.personByGithub(user);
  }

  /** Everyone with GitHub, owner first; what the chat model needs to search 「我的 PR」「Bob 的 PR」. */
  githubLogins(): { name: string; login: string; owner: boolean }[] {
    return this.#store
      .people()
      .flatMap((person) => (person.github?.login ? [{ name: person.name, login: person.github.login, owner: person.sunnyUid === this.#ownerUid }] : []))
      .sort((a, b) => Number(b.owner) - Number(a.owner));
  }

  larkOf(sunnyUid: string): string | undefined {
    return this.#store.personBySunny(sunnyUid)?.larkOpenId;
  }

  sunnyOf(larkOpenId: string): Person | undefined {
    return this.#store.personByLark(larkOpenId);
  }

  /**
   * A name someone typed (「bob」) → 飞书 open_id: a bound person whose Sunny name contains it,
   * else a 飞书 search with one hit or one exact name. Case-insensitive; undefined when unsure.
   */
  async resolve(name: string): Promise<string | undefined> {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return undefined;
    const bound = this.#store.people().filter((person) => person.name.toLowerCase().includes(wanted));
    if (bound.length === 1) return bound[0]!.larkOpenId;
    const users = (await this.#search(name)) ?? [];
    const exact = users.filter((user) => user.name.toLowerCase() === wanted);
    return (exact.length === 1 ? exact[0] : users.length === 1 ? users[0] : undefined)?.openId;
  }

  /** Called for every speaker; cheap when the person is known. Never throws. */
  async learn(userId: bigint): Promise<void> {
    const uid = userId.toString();
    if (this.#searchBroken || this.#inflight.has(uid) || this.#store.personBySunny(uid)) return;
    const missedAt = Number(this.#store.get(`people.miss:${uid}`) ?? 0);
    if (Date.now() - missedAt < missTtlMs) return;
    this.#inflight.add(uid);
    try {
      const name = await this.#directory.userName(userId);
      if (name === fallback(userId)) return;
      const users = await this.#search(name);
      if (!users) return;
      const exact = users.filter((user) => user.name === name);
      if (exact.length === 1) {
        this.#store.bindPerson({ sunnyUid: uid, larkOpenId: exact[0]!.openId, name, source: "auto" });
        log.info("people bound", { uid, name, source: "auto" });
        // Sunny names are self-chosen: a copied colleague's name binds too, so the owner sees every one.
        await this.#say(`已自动绑定：Sunny ${name}（${uid}）= 飞书 ${exact[0]!.name}${exact[0]!.department ? `（${exact[0]!.department}）` : ""}。不对就回「解绑 ${uid}」。`);
        return;
      }
      this.#store.set(`people.miss:${uid}`, String(Date.now()));
      if (users.length === 0) return;
      this.#choices.set(uid, users.slice(0, 9));
      await this.#say(`「${name}」（Sunny ${uid}）在飞书里对不上唯一的人：\n${renderChoices(users.slice(0, 9))}\n回「绑定 ${uid} 序号」，或「绑定 ${uid} 名字/邮箱」。`);
    } catch (error) {
      log.warn("people learn failed", { uid, error: String(error) });
    } finally {
      this.#inflight.delete(uid);
    }
  }

  /** Owner DM: 绑定 / 解绑 / 谁是谁. Returns the reply, or undefined when the text is not for us. */
  async handleOwnerDm(text: string): Promise<string | undefined> {
    const trimmed = text.trim();
    if (/^(谁是谁|人员映射|映射表|身份表)$/.test(trimmed)) return this.#render();
    const github = /^(绑定|解绑)\s+(\d+)\s+(?:github|gh)(?:\s+@?([A-Za-z0-9-]{1,39}))?$/i.exec(trimmed);
    if (github) {
      const [, verb, uid, login] = github as unknown as [string, string, string, string | undefined];
      if (!this.#store.personBySunny(uid)) return `${uid} 还没绑飞书，先「绑定 ${uid} 名字」`;
      if (verb === "解绑") {
        this.#store.bindGithub(uid, undefined);
        return `已解绑 ${uid} 的 GitHub`;
      }
      if (!login) return `要给 GitHub 用户名：绑定 ${uid} github 用户名`;
      if (!this.#githubUser) return "查不了 GitHub 账号";
      let user: GithubUser | undefined;
      try {
        user = await this.#githubUser(login);
      } catch (error) {
        return `查不了 GitHub：${String(error).split("\n")[0]!.slice(0, 160)}`;
      }
      if (!user) return `GitHub 上没有 ${login}`;
      this.#store.bindGithub(uid, user);
      return `已绑定：${this.#store.personBySunny(uid)?.name || uid} = GitHub ${user.login}（${user.id}）`;
    }
    const unbind = /^解绑\s+(\d+)$/.exec(trimmed);
    if (unbind) return this.#store.unbindPerson(unbind[1]!) ? `已解绑 ${unbind[1]}` : `${unbind[1]} 本来就没绑定`;
    const bind = /^绑定\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!bind) return undefined;
    const [, uid, target] = bind as unknown as [string, string, string];
    const shown = this.#choices.get(uid);
    const pick = /^\d$/.test(target) && shown ? shown[Number(target) - 1] : undefined;
    if (pick) return this.#bindByOwner(uid, pick);
    const users = await this.#search(target);
    if (!users) return "飞书通讯录现在搜不了，看日志。";
    const exact = users.filter((user) => user.name === target);
    const only = exact.length === 1 ? exact[0] : users.length === 1 ? users[0] : undefined;
    if (only) return this.#bindByOwner(uid, only);
    if (users.length === 0) return `飞书里没搜到「${target}」`;
    this.#choices.set(uid, users.slice(0, 9));
    return `「${target}」有好几个：\n${renderChoices(users.slice(0, 9))}\n回「绑定 ${uid} 序号」。`;
  }

  async #bindByOwner(uid: string, user: LarkUser): Promise<string> {
    const sunnyName = await this.#directory.userName(BigInt(uid));
    this.#store.bindPerson({ sunnyUid: uid, larkOpenId: user.openId, name: sunnyName, source: "owner" });
    this.#choices.delete(uid);
    log.info("people bound", { uid, name: sunnyName, source: "owner" });
    return `已绑定：Sunny ${sunnyName}（${uid}）= 飞书 ${user.name}${user.department ? `（${user.department}）` : ""}`;
  }

  /** undefined = the search itself failed (logged; the scope hint goes to the owner once). */
  async #search(query: string): Promise<LarkUser[] | undefined> {
    try {
      return await this.#base.searchUser(query);
    } catch (error) {
      const message = String(error);
      log.warn("飞书 user search failed", { error: message.slice(0, 200) });
      if (/scope/i.test(message) && !this.#searchBroken) {
        this.#searchBroken = true;
        await this.#say("本鱼查不了飞书通讯录（缺 contact:user:search 权限），Sunny↔飞书 人员映射先停了。授权：lark-cli auth login --scope \"contact:user:search\"，然后重启本鱼。");
      }
      return undefined;
    }
  }

  async #render(): Promise<string> {
    // Names change; ids don't. Refresh the cached Sunny names before showing them.
    const names = await this.#directory.userNames(this.#store.people().map((person) => BigInt(person.sunnyUid))).catch(() => new Map<string, string>());
    for (const [uid, name] of names) if (name !== fallback(BigInt(uid))) this.#store.renamePerson(uid, name);
    const people = this.#store.people();
    if (people.length === 0) return "还没有人员映射。";
    const label = { config: "配置", auto: "自动", owner: "手动" } as const;
    const owner = people.filter((person) => person.sunnyUid === this.#ownerUid);
    const rows = [...owner, ...people.filter((person) => person.sunnyUid !== this.#ownerUid)].map((person) =>
      [
        `${person.name || "?"}${person.sunnyUid === this.#ownerUid ? "（你）" : ""}`,
        `  Sunny ${person.sunnyUid}`,
        `  飞书 ${person.larkOpenId}（${label[person.source]}）`,
        `  GitHub ${person.github ? `${person.github.login}（${person.github.id}）` : "—"}`,
      ].join("\n"),
    );
    return [...rows, "改：「绑定 <uid> 名字」「绑定 <uid> github 用户名」「解绑 <uid> github」「解绑 <uid>」"].join("\n");
  }
}

const renderChoices = (users: LarkUser[]) =>
  users.map((user, index) => `${index + 1}. ${user.name}${user.department ? `（${user.department}）` : ""}`).join("\n");
