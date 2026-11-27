import OpenAI from "openai";
import type { Config } from "../config.ts";
import { resolveApiKey } from "./deepseek.ts";

/** Turns a picture into text the rest of the pipeline already understands. Tests substitute their own. */
export type Vision = { describe(image: Uint8Array, mime: string, instruction?: string): Promise<string> };

export const visionInstruction = `你在帮研发团队看群里发的截图。用中文输出，不超过 500 字，分三段：
原文：截图里能读到的文字（报错信息、按钮、标题、提示语原样抄下，读不清的写「看不清」）
画面：哪个页面，界面上有什么异常（错位、遮挡、空白、报错弹窗、闪退、加载失败），没有异常就说没有。截图上没有明确标志时，不要猜是 iOS、Android 还是 Mac
判断：这像不像在报 bug 或提需求，一句话
纯文本，不要用 Markdown。`;

/** `view_image` in a chat: any picture, a sticker included, described once for the chat model to read. */
export const chatViewInstruction = `你在帮一个聊天机器人看群聊 / 私聊里的一张图（截图、照片或表情包）。用中文输出，不超过 300 字，纯文本，不要用 Markdown：
文字：图里能读到的字原样抄下，没有就写「无」
画面：画的是什么、谁在做什么
意思：表情包或梗图表达的情绪 / 意思；截图就说是什么页面、有没有报错`;

/** One call per image; only made when a screenshot is about to be judged (capture / observe), never for every image. */
export function openAiVision(config: Config): Vision | undefined {
  const vision = config.vision;
  if (!vision?.model) return undefined;
  const client = new OpenAI({
    apiKey: resolveApiKey(config, vision.keychainService ?? config.deepseek.keychainService),
    baseURL: vision.baseURL ?? config.deepseek.baseURL,
  });
  return {
    async describe(image, mime, instruction = visionInstruction) {
      const response = await client.chat.completions.create({
        model: vision.model,
        temperature: 0,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: instruction },
              { type: "image_url", image_url: { url: `data:${mime};base64,${Buffer.from(image).toString("base64")}` } },
            ],
          },
        ],
        // Recognition runs inside a chat's queue: a stuck request must not hold the chat for the SDK's ten minutes.
      }, { timeout: 60_000, maxRetries: 1 });
      return response.choices[0]?.message.content?.trim() ?? "";
    },
  };
}
