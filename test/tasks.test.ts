import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_DEEP_LINK_PROMPT_LENGTH,
  buildNewThreadDeepLink,
  parseNewThreadDeepLink
} from "../src/codexBridge/deepLink.js";
import { PROMPT_DATA_BOUNDARY, buildTaskPrompt } from "../src/domain/prompts.js";
import {
  DEMO_TASKS,
  TASK_STATUS_LABELS,
  getDemoTask,
  listDemoTasks
} from "../src/domain/tasks.js";

test("demo task fixture exposes exactly three fake tasks with unique ids", () => {
  assert.equal(DEMO_TASKS.length, 3);
  assert.equal(listDemoTasks().length, 3);
  assert.equal(new Set(DEMO_TASKS.map((task) => task.id)).size, 3);
  for (const task of DEMO_TASKS) {
    assert.equal(task.dataTrust, "demo");
    assert.ok(task.title.length > 0);
    assert.ok(task.acceptance.length > 0);
    assert.ok(task.labels.length > 0);
    assert.ok(task.status in TASK_STATUS_LABELS);
    assert.equal(getDemoTask(task.id), task);
  }
  assert.equal(getDemoTask("missing"), undefined);
});

test("task prompt includes task context, acceptance criteria and a data boundary note", () => {
  const task = DEMO_TASKS[1];
  assert.ok(task);
  const prompt = buildTaskPrompt(task);
  assert.match(prompt, new RegExp(task.id));
  assert.match(prompt, new RegExp(task.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  for (const item of task.acceptance) {
    assert.ok(prompt.includes(`- ${item}`));
  }
  assert.ok(prompt.includes(PROMPT_DATA_BOUNDARY));
  assert.ok(prompt.includes("请按任务的验收标准实施改动"));
});

test("prompt mode overrides the default mode instruction", () => {
  const task = DEMO_TASKS[0];
  assert.ok(task);
  const explore = buildTaskPrompt(task, "explore");
  const implement = buildTaskPrompt(task, "implement");
  assert.notEqual(explore, implement);
  assert.ok(explore.includes("只读检查"));
  assert.ok(implement.includes("实施改动"));
});

test("new-thread deep link encodes spaces, unicode and special characters", () => {
  const path = "C:\\Users\\张三\\Desktop\\项目 A";
  const prompt = "请处理 #1 & 100% 完成";
  const link = buildNewThreadDeepLink({ path, prompt });
  assert.ok(link.startsWith("codex://threads/new?path="));
  assert.ok(link.includes("%20"));
  assert.ok(!link.includes("+"));
  assert.deepEqual(parseNewThreadDeepLink(link), { kind: "new", path, prompt });
});

test("new-thread deep link validation and parsing reject invalid inputs", () => {
  assert.throws(() => buildNewThreadDeepLink({ path: "   " }), /non-empty workspace path/);
  assert.throws(
    () => buildNewThreadDeepLink({ path: "C:\\repo", prompt: "x".repeat(MAX_DEEP_LINK_PROMPT_LENGTH + 1) }),
    /too long/
  );
  assert.equal(parseNewThreadDeepLink("https://threads/new?path=x"), null);
  assert.equal(parseNewThreadDeepLink("codex://threads/new"), null);
  assert.equal(parseNewThreadDeepLink("not a url"), null);
  const withoutPrompt = buildNewThreadDeepLink({ path: "C:\\repo" });
  assert.equal(withoutPrompt, "codex://threads/new?path=C%3A%5Crepo");
});
