/**
 * Facts that look like memories but are not, checked in code because the
 * model keeps writing them anyway (2026-11-07: 45 of 121 live memories):
 * - capability: 「大肥鱼不能发语音」. What the fish can do comes from its build (brain/abilities.ts);
 *   a remembered 「不能」 outlives the upgrade that made it false and keeps being repeated.
 * - persona: 「大肥鱼自称本鱼」「爱吃白米饭」. The persona file says it already; echoes only pile up.
 * Joins and recalls are left to the prompt: Sunny is an IM, so 「撤回了消息」「邀请成员」 are its bugs too.
 * Only 大肥鱼 / 本鱼 count as the fish: 「小助手」 may be a Sunny feature people talk about.
 */
export type Junk = "capability" | "persona";

const fish = "(?:大肥鱼|本鱼)";
const rules: [Junk, RegExp][] = [
  // Bare 「支持」 is left out on purpose: 「大肥鱼更新了需求单：所有页面都要支持深色模式」 is real work.
  ["capability", new RegExp(`${fish}[^。；;\\n]{0,15}?(?:不能|无法|不会|只会|只能|没法|连不上|没有?连接|没有?接入|没有[^。，]{0,6}(?:能力|工具)|不支持|看不到|拉不到|查不了|不了|还会|会发|能发|能拉|能查|能看|能帮|能陪|能写|希望(?:获得|增加|具备)|记忆存储|存储(?:的)?信息)`)],
  ["persona", new RegExp(`${fish}[^。；;\\n]{0,12}?(?:自称|白米饭|咖喱|鲸鱼娘|MBTI|INTP|性格|口头禅|懒|最喜欢|最爱|爱吃|喜欢吃)|以[“"「]?本鱼[”"」]?自称`)],
];

export function junk(content: string): Junk | undefined {
  return rules.find(([, pattern]) => pattern.test(content))?.[0];
}
