import type { WorkKind } from "../config.ts";

/**
 * Cheap gate in front of the model for passive detection: only messages that look like a
 * bug report or a feature request are worth a model call. Recall over precision; the model
 * and then the owner filter the rest.
 */
const patterns: Record<WorkKind, RegExp> = {
  bug: /闪退|崩溃|crash|报错|bug|异常|卡死|卡住|白屏|黑屏|不显示|显示不|打不开|发不出|收不到|加载不出|失败|没反应|错乱|丢失|复现|不生效|没生效/i,
  todo: /能不能|可不可以|希望|建议|需求|要是能|加个|加一个|支持一下|想要|增加|新增|优化一下/,
};

export function prefilter(text: string): WorkKind[] {
  if (text.length < 6) return [];
  return (Object.keys(patterns) as WorkKind[]).filter((kind) => patterns[kind].test(text));
}
