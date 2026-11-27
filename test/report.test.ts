import assert from "node:assert/strict";
import { test } from "node:test";
import { clip, composeDetail, verbatimLog } from "../src/secretary/report.ts";

const pasted = `Mac 上发视频必崩，日志如下：
Thread 0 Crashed:: Dispatch queue: com.apple.main-thread
0   AVFoundation   0x1a2b3c  -[AVAssetExportSession exportAsynchronously] + 120
1   Sunny          0x00ff11  VideoUploader.export(_:) + 88
Error Domain=AVFoundationErrorDomain Code=-11800`;

test("a bug reads 现象 / 复现 / 期望 / 环境 / 截图 / 日志, each only when present", () => {
  const body = composeDetail(
    "bug",
    {
      detail: "发送视频时 App 闪退",
      steps: ["打开任意页面", "选择一段视频发送"],
      expected: "视频正常发出",
      environment: "Mac 1.2.0",
      log: "Thread 0 Crashed:: Dispatch queue: com.apple.main-thread\nError Domain=AVFoundationErrorDomain Code=-11800",
    },
    pasted,
    "原文：上传失败\n画面：相册页弹出错误弹窗",
  );
  assert.equal(
    body,
    [
      "现象：发送视频时 App 闪退",
      "复现：\n（1）打开任意页面\n（2）选择一段视频发送",
      "期望：视频正常发出",
      "环境：Mac 1.2.0",
      "截图：\n原文：上传失败\n画面：相册页弹出错误弹窗",
      "日志：\n```\nThread 0 Crashed:: Dispatch queue: com.apple.main-thread\nError Domain=AVFoundationErrorDomain Code=-11800\n```",
    ].join("\n\n"),
  );
  assert.equal(composeDetail("bug", { detail: "白屏" }, "白屏"), "现象：白屏");
});

test("a log line the model shortened comes back whole", () => {
  assert.equal(verbatimLog("Error Domain=AVFoundationErrorDomain Code=-11800", "12:00:01 [Upload] export failed: Error Domain=AVFoundationErrorDomain Code=-11800\nok"), "12:00:01 [Upload] export failed: Error Domain=AVFoundationErrorDomain Code=-11800");
});

test("log lines the report does not contain are dropped: a log is evidence, not a paraphrase", () => {
  const log = verbatimLog("Error Domain=AVFoundationErrorDomain Code=-11800\nNSInternalInconsistencyException: invented\n   1   Sunny          0x00ff11  VideoUploader.export(_:) + 88", pasted);
  assert.equal(log, "Error Domain=AVFoundationErrorDomain Code=-11800\n1   Sunny          0x00ff11  VideoUploader.export(_:) + 88", "lines come back as the report wrote them");
  assert.equal(verbatimLog(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"), Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n")).split("\n").length, 15);
});

test("the screenshot keeps what was read and seen, not vision's 判断 note", () => {
  const vision = "原文：上传失败\n\n画面：相册页弹出错误弹窗\n\n判断：像在报 bug，需要排查。";
  assert.equal(composeDetail("bug", {}, "", vision), "截图：\n原文：上传失败\n画面：相册页弹出错误弹窗");
  assert.equal(composeDetail("bug", {}, "", "原文：上传失败\n判断：像 bug"), "截图：\n原文：上传失败");
  const markdown = "**原文**：\n顶部标题：“相册”。弹窗：“上传失败”。\n**画面**：\n相册页弹出报错弹窗。\n**判断**：\n这很像 iOS 端的 Bug。";
  assert.equal(composeDetail("bug", {}, "", markdown), "截图：\n原文：顶部标题：“相册”。弹窗：“上传失败”。\n画面：相册页弹出报错弹窗。");
});

test("a requirement keeps its prose and gains what the reference picture shows", () => {
  assert.equal(composeDetail("todo", { detail: "目标：笔记能加标签", log: "x" }, "x", "画面：标签选择草图"), "目标：笔记能加标签\n\n参考图：\n画面：标签选择草图");
});

test("long quotes are clipped with their length", () => {
  assert.equal(clip("短"), "短");
  assert.match(clip("长".repeat(600)), /^长{500}…（共 600 字）$/);
});
