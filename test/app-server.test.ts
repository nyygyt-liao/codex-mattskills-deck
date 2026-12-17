import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { CodexAppServerClient, probeAppServer } from "../src/codexBridge/appServer.js";

function codexAvailable(): boolean {
  const command = process.env.CODEX_CLI_PATH ?? "codex";
  const result = spawnSync(command, ["--version"], { encoding: "utf8", timeout: 10000, windowsHide: true });
  return result.status === 0;
}

const hasCodex = codexAvailable();

test("probeAppServer reports a clear error for a missing executable", async () => {
  const result = await probeAppServer({
    command: process.platform === "win32" ? "definitely-not-a-real-codex-binary.exe" : "definitely-not-a-real-codex-binary",
    timeoutMs: 3000
  });
  assert.equal(result.available, false);
  assert.equal(result.initialized, false);
  assert.match(result.error ?? "", /Failed to start|ENOENT|exited/i);
  assert.equal(result.dataTrust, "local-codex-app-server");
});

test(
  "short-lived codex app-server lists threads and cleans up a test thread",
  { skip: hasCodex ? false : "codex CLI is not available on this machine", timeout: 60000 },
  async () => {
    const listProbe = await probeAppServer({ limit: 3 });
    assert.equal(listProbe.available, true, listProbe.error);
    assert.equal(listProbe.initialized, true);
    assert.ok(listProbe.threads.length <= 3);
    for (const thread of listProbe.threads) {
      assert.ok(thread.id.length > 0);
    }

    const threadProbe = await probeAppServer({ createTestThread: true, limit: 3 });
    assert.equal(threadProbe.available, true, threadProbe.error);
    assert.ok(threadProbe.testThread);
    assert.equal(threadProbe.testThread.created, true);
    assert.equal(threadProbe.testThread.cleanedUp, true, threadProbe.testThread.cleanupError);
    assert.equal(threadProbe.testThread.cleanupMethod, "thread/delete");

    const client = await CodexAppServerClient.connect();
    try {
      const after = await client.listThreads({ limit: 100 });
      assert.equal(after.some((thread) => thread.id === threadProbe.testThread?.id), false);
    } finally {
      await client.close();
    }
  }
);
