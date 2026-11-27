/** A document or picture → the text in it, page by page. Tests substitute their own. */
export type Ocr = (bytes: Uint8Array, name: string) => Promise<string>;

type OcrResult = { pages?: { text?: string; finish_reason?: string }[]; error?: { message?: string } };

/**
 * DeepSeek's OCR tool API (`POST /v1/tools/ocr`, multipart): PDF, Word, PowerPoint and images,
 * billed per recognized page. A failure after recognition started comes back as HTTP 200 with an
 * `error` key, so both are checked.
 */
export function deepSeekOcr(apiKey: string, baseURL: string): Ocr {
  const endpoint = `${new URL(baseURL).origin}/v1/tools/ocr`;
  return async (bytes, name) => {
    const form = new FormData();
    form.set("purpose", "text_recognition");
    form.set("file", new Blob([bytes as Uint8Array<ArrayBuffer>]), name);
    // The API caps a job at 180 s end to end.
    const response = await fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${apiKey}` }, body: form, signal: AbortSignal.timeout(180_000) });
    const body = (await response.text()).trim();
    let result: OcrResult;
    try {
      result = JSON.parse(body) as OcrResult;
    } catch {
      throw new Error(`OCR HTTP ${response.status}`);
    }
    if (!response.ok || result.error) throw new Error(`OCR 失败：${result.error?.message ?? `HTTP ${response.status}`}`);
    const pages = result.pages ?? [];
    return pages.map((page, index) => `${pages.length > 1 ? `—— 第 ${index + 1} 页 ——\n` : ""}${page.text ?? ""}${page.finish_reason === "length" ? "\n（这一页没读完）" : ""}`).join("\n\n");
  };
}
