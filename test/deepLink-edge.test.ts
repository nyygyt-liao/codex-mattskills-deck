import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_DEEP_LINK_PATH_LENGTH,
  MAX_DEEP_LINK_PROMPT_LENGTH,
  buildNewThreadDeepLink,
  parseNewThreadDeepLink
} from "../src/codexBridge/deepLink.js";

test("deep link trims whitespace, handles Windows/UNC paths and round-trips", () => {
  for (const target of ["C:\\repo", "\\\\server\\share\\项目 A", "C:\\Users\\张三\\a & b#c?d"]) {
    const link = buildNewThreadDeepLink({ path: `  ${target}  `, prompt: " 保留前后空格 " });
    assert.ok(link.startsWith("codex://threads/new?"));
    assert.ok(!link.includes(" "));
    const parsed = parseNewThreadDeepLink(link);
    assert.ok(parsed);
    assert.equal(parsed.path, target);
    assert.equal(parsed.prompt, " 保留前后空格 ");
  }
});

test("deep link rejects empty, control-character, overly long paths and prompts", () => {
  assert.throws(() => buildNewThreadDeepLink({ path: " \t " }), /non-empty/);
  assert.throws(() => buildNewThreadDeepLink({ path: "C:\\repo\nnext" }), /control/);
  assert.throws(() => buildNewThreadDeepLink({ path: "C:\\repo\0" }), /control/);
  assert.throws(() => buildNewThreadDeepLink({ path: "x".repeat(MAX_DEEP_LINK_PATH_LENGTH + 1) }), /too long/);
  assert.throws(
    () => buildNewThreadDeepLink({ path: "C:\\repo", prompt: "p".repeat(MAX_DEEP_LINK_PROMPT_LENGTH + 1) }),
    /too long/
  );
  const atLimit = buildNewThreadDeepLink({ path: "C:\\repo", prompt: "p".repeat(MAX_DEEP_LINK_PROMPT_LENGTH) });
  assert.ok(atLimit.length > MAX_DEEP_LINK_PROMPT_LENGTH);
});
