/**
 * One global memory store, isolated by visibility.
 * `isVisible` is the specification; `recallWhere` is its SQL form. Tests keep them in agreement.
 */

export type Visibility = "global" | "person" | "group" | "private" | "owner";

export type MemoryScope = {
  visibility: Visibility;
  /** person / private: the Sunny uid the memory is about. */
  subjectId: string | null;
  /** group: the group id it was learned in. */
  groupId: string | null;
};

export type Scene =
  | { kind: "group"; groupId: string; speakerId: string; presentIds: string[] }
  | { kind: "dm"; userId: string; isOwner: boolean };

export function isVisible(memory: MemoryScope, scene: Scene): boolean {
  switch (memory.visibility) {
    case "global":
      return true;
    case "person":
      return scene.kind === "group"
        ? memory.subjectId === scene.speakerId || scene.presentIds.includes(memory.subjectId ?? "")
        : memory.subjectId === scene.userId;
    case "group":
      return scene.kind === "group" && memory.groupId === scene.groupId;
    case "private":
      return scene.kind === "dm" && memory.subjectId === scene.userId;
    case "owner":
      return scene.kind === "dm" && scene.isOwner;
  }
}

export function recallWhere(scene: Scene): { sql: string; params: string[] } {
  if (scene.kind === "group") {
    const people = [scene.speakerId, ...scene.presentIds];
    return {
      sql: `(visibility = 'global'
        OR (visibility = 'person' AND subject_id IN (${people.map(() => "?").join(", ")}))
        OR (visibility = 'group' AND group_id = ?))`,
      params: [...people, scene.groupId],
    };
  }
  return {
    sql: `(visibility = 'global'
      OR (visibility IN ('person', 'private') AND subject_id = ?)
      ${scene.isOwner ? "OR visibility = 'owner'" : ""})`,
    params: [scene.userId],
  };
}

/** What the extraction model proposes for one fact. It never chooses a visibility directly. */
export type FactProposal = {
  about: "speaker" | "group" | "self";
  /** The model judged it a public, portable trait of the speaker (name, role, preference). */
  personTrait: boolean;
};

/**
 * Turns a proposal into a scope, always erring towards the narrower one:
 * nothing extracted becomes `global`; a DM never leaks past `private`.
 */
export function clampVisibility(proposal: FactProposal, scene: Scene): MemoryScope {
  if (scene.kind === "dm") {
    return { visibility: "private", subjectId: scene.userId, groupId: null };
  }
  if (proposal.about === "speaker" && proposal.personTrait) {
    return { visibility: "person", subjectId: scene.speakerId, groupId: null };
  }
  return { visibility: "group", subjectId: null, groupId: scene.groupId };
}
