import assert from "node:assert/strict";
import { test } from "node:test";
import { clampLane, laneOverride, triage } from "../src/work/triage.ts";

const answering = (answer: unknown) => ({ completeJSON: async <T>() => answer as T });

test("查 / 轻 / 重 in front of a task picks the lane", () => {
  assert.deepEqual(laneOverride("查 启动页动画怎么实现的"), { lane: "ask", task: "启动页动画怎么实现的" });
  assert.deepEqual(laneOverride("轻 登录按钮改成「继续」"), { lane: "light", task: "登录按钮改成「继续」" });
  assert.deepEqual(laneOverride("heavy 重写同步"), { lane: "heavy", task: "重写同步" });
  assert.equal(laneOverride("查一下 SPB-0123"), undefined, "the word has to stand alone");
  assert.equal(laneOverride("重"), undefined, "a lane with no task is not an override");
});

test("the model sorts; a change is never answered without a review", async () => {
  assert.deepEqual(await triage("启动页动画怎么实现的", "", answering({ lane: "ask", reason: "只问现状" })), { lane: "ask", reason: "只问现状" });
  assert.equal((await triage("把登录按钮文案改成继续", "", answering({ lane: "ask", reason: "" }))).lane, "light");
  assert.equal((await triage("相册闪退", "", answering({ lane: "heavy", reason: "原因不明" }))).lane, "heavy");
  assert.equal(clampLane("light", "改个颜色"), "light");
});

test("no model, a failing model and a nonsense answer all land on heavy", async () => {
  assert.equal((await triage("看下闪退", "")).lane, "heavy");
  assert.equal((await triage("看下闪退", "", answering({ lane: "trivial" }))).lane, "heavy");
  const failing = { completeJSON: async () => Promise.reject(new Error("network")) };
  assert.deepEqual(await triage("看下闪退", "", failing), { lane: "heavy", reason: "分档没成，按重任务走" });
});
