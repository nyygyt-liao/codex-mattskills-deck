import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearSessionCache,
  parseSessionJsonl,
  querySessions,
  readSessionFile,
  scanSessions
} from "../src/codexBridge/sessions.js";

const SESSION_ID = "01a28269-a251-7ee2-803d-9bb65eec4d34";

function jsonl(records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n");
}

test("parser extracts session id, cwd, timestamps and completed status", () => {
  const text = jsonl([
    {
      timestamp: "2026-12-17T05:11:34.964Z",
      type: "session_meta",
      payload: {
        session_id: SESSION_ID,
        id: SESSION_ID,
        timestamp: "2026-12-17T05:11:30.647Z",
        cwd: "C:\\Users\\demo\\Desktop\\项目 A",
        originator: "Codex Desktop",
        cli_version: "0.178.0-alpha.5",
        source: "vscode"
      }
    },
    {
      timestamp: "2026-12-17T05:11:35.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "t1" }
    },
    {
      timestamp: "2026-12-17T05:11:36.000Z",
      type: "event_msg",
      payload: { type: "item_completed" }
    },
    {
      timestamp: "2026-12-17T05:11:40.000Z",
      type: "event_msg",
      payload: { type: "task_complete", turn_id: "t1" }
    }
  ]);
  const summary = parseSessionJsonl(text, { filePath: "C:\\sessions\\rollout.jsonl" });
  assert.equal(summary.sessionId, SESSION_ID);
  assert.equal(summary.cwd, "C:\\Users\\demo\\Desktop\\项目 A");
  assert.equal(summary.createdAt, "2026-12-17T05:11:30.647Z");
  assert.equal(summary.lastActivityAt, "2026-12-17T05:11:40.000Z");
  assert.equal(summary.lastActivityType, "task_complete");
  assert.equal(summary.status, "idle");
  assert.equal(summary.startedTurns, 1);
  assert.equal(summary.completedTurns, 1);
  assert.equal(summary.malformedLines, 0);
  assert.equal(summary.truncated, false);
  assert.equal(summary.originator, "Codex Desktop");
  assert.equal(summary.cliVersion, "0.178.0-alpha.5");
  assert.equal(summary.dataTrust, "local-session-metadata");
});

test("parser marks an unfinished turn as running", () => {
  const text = jsonl([
    {
      timestamp: "2026-12-17T05:11:34.964Z",
      type: "session_meta",
      payload: { id: SESSION_ID, cwd: "C:\\repo" }
    },
    {
      timestamp: "2026-12-17T05:11:35.000Z",
      type: "event_msg",
      payload: { type: "task_started" }
    },
    {
      timestamp: "2026-12-17T05:11:36.000Z",
      type: "event_msg",
      payload: { type: "item_completed" }
    }
  ]);
  const summary = parseSessionJsonl(text);
  assert.equal(summary.status, "running");
  assert.equal(summary.lastActivityType, "item_completed");
  assert.equal(summary.startedTurns, 1);
  assert.equal(summary.completedTurns, 0);
});

test("parser tolerates malformed lines, BOM, CRLF and unknown record shapes", () => {
  const text =
    "\uFEFF" +
    [
      "{not json",
      "",
      "42",
      "null",
      "[]",
      JSON.stringify({
        timestamp: "not-a-date",
        type: "session_meta",
        payload: { id: SESSION_ID, cwd: 123 }
      }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
      JSON.stringify({ type: "turn_context", payload: { cwd: "C:\\fallback-cwd" } }),
      JSON.stringify({ type: "weird_future_record", payload: { anything: true } }),
      '{"timestamp":"2026-12-17T06:00:00.000Z","type":"response_item","payload":{"type":"message"}}'
    ].join("\r\n");
  const summary = parseSessionJsonl(text);
  assert.equal(summary.sessionId, SESSION_ID);
  assert.equal(summary.cwd, "C:\\fallback-cwd");
  assert.equal(summary.malformedLines, 4);
  assert.equal(summary.status, "idle");
  assert.equal(summary.createdAt, null);
  assert.equal(summary.lastActivityAt, "2026-12-17T06:00:00.000Z");
  assert.equal(summary.lastActivityType, "message");
});

test("parser falls back to a UUID in the filename and reports unknown status", () => {
  const summary = parseSessionJsonl('{"type":"session_meta","payload":{}}\n', {
    filePath: `C:\\sessions\\rollout-2026-12-17T13-11-30-${SESSION_ID}.jsonl`
  });
  assert.equal(summary.sessionId, SESSION_ID);
  assert.equal(summary.cwd, null);
  assert.equal(summary.status, "unknown");
  assert.equal(summary.lastActivityAt, null);
  assert.equal(parseSessionJsonl("").sessionId, "unknown");
});

test("parser marks truncated input and ignores the cut tail line", () => {
  const goodLine = JSON.stringify({
    timestamp: "2026-12-17T05:00:00.000Z",
    type: "session_meta",
    payload: { id: SESSION_ID, cwd: "C:\\repo" }
  });
  const summary = parseSessionJsonl(`${goodLine}\n{"type":"event_msg","pay`, { truncated: true });
  assert.equal(summary.truncated, true);
  assert.equal(summary.sessionId, SESSION_ID);
  assert.equal(summary.malformedLines, 0);
});

test("scanSessions reads nested JSONL files, sorts by activity and reports errors", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "mattskills-sessions-"));
  const nestedDir = path.join(rootDir, "2026", "12", "17");
  await mkdir(nestedDir, { recursive: true });
  const olderId = "11111111-1111-4111-8111-111111111111";
  const newerId = "22222222-2222-4222-8222-222222222222";
  await writeFile(
    path.join(nestedDir, `rollout-${olderId}.jsonl`),
    jsonl([
      {
        timestamp: "2026-12-16T10:00:00.000Z",
        type: "session_meta",
        payload: { id: olderId, cwd: "C:\\older" }
      },
      {
        timestamp: "2026-12-16T10:01:00.000Z",
        type: "event_msg",
        payload: { type: "task_complete" }
      }
    ]),
    "utf8"
  );
  await writeFile(
    path.join(rootDir, `rollout-${newerId}.jsonl`),
    jsonl([
      {
        timestamp: "2026-12-17T10:00:00.000Z",
        type: "session_meta",
        payload: { id: newerId, cwd: "C:\\newer" }
      },
      {
        timestamp: "2026-12-17T10:01:00.000Z",
        type: "event_msg",
        payload: { type: "task_started" }
      }
    ]),
    "utf8"
  );
  await writeFile(path.join(rootDir, "notes.txt"), "ignore me", "utf8");
  await writeFile(path.join(rootDir, "broken.jsonl"), "{oops\n", "utf8");

  const result = await scanSessions({ sessionsDir: rootDir, limit: 10 });
  assert.equal(result.scannedFiles, 3);
  assert.equal(result.sessions.length, 3);
  assert.equal(result.sessions[0]?.sessionId, newerId);
  assert.equal(result.sessions[0]?.status, "running");
  assert.equal(result.sessions[0]?.cwd, "C:\\newer");
  const older = result.sessions.find((session) => session.sessionId === olderId);
  assert.ok(older);
  assert.equal(older.status, "idle");
  assert.equal(older.cwd, "C:\\older");
  const broken = result.sessions.find((session) => session.filePath.endsWith("broken.jsonl"));
  assert.ok(broken);
  assert.equal(broken.sessionId, "unknown");
  assert.equal(result.malformedLines, 1);
  assert.deepEqual(result.errors, []);

  const limited = await scanSessions({ sessionsDir: rootDir, limit: 1 });
  assert.equal(limited.sessions.length, 1);
  assert.equal(limited.sessions[0]?.sessionId, newerId);
});

test("scanSessions degrades gracefully when the sessions directory is missing", async () => {
  const missingDir = path.join(os.tmpdir(), `mattskills-missing-${Date.now()}`);
  const result = await scanSessions({ sessionsDir: missingDir });
  assert.equal(result.sessions.length, 0);
  assert.equal(result.scannedFiles, 0);
  assert.equal(result.errors.length, 1);
});

test("readSessionFile enforces the size cap", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mattskills-session-file-"));
  const filePath = path.join(dir, "rollout.jsonl");
  const text = jsonl([
    { timestamp: "2026-12-17T05:00:00.000Z", type: "session_meta", payload: { id: SESSION_ID, cwd: "C:\\repo" } },
    { timestamp: "2026-12-17T05:01:00.000Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-12-17T05:02:00.000Z", type: "event_msg", payload: { type: "task_complete" } }
  ]);
  await writeFile(filePath, text, "utf8");
  const capped = await readSessionFile(filePath, { maxBytes: 300 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.sessionId, SESSION_ID);
  assert.equal(capped.status, "running");
  const full = await readSessionFile(filePath);
  assert.equal(full.truncated, false);
  assert.equal(full.status, "idle");
  assert.ok(full.fileModifiedAt !== null);
});

test("real local Codex sessions (when present) parse into readable summaries", async () => {
  const result = await scanSessions({ limit: 5 });
  if (result.scannedFiles < 2) {
    // Public CI machines typically have no local Codex session history.
    return;
  }
  assert.ok(result.sessions.length >= 2);
  for (const session of result.sessions) {
    assert.equal(typeof session.sessionId, "string");
    assert.ok(session.sessionId.length > 0);
    assert.ok(session.cwd === null || typeof session.cwd === "string");
    assert.ok(["running", "idle", "unknown"].includes(session.status));
  }
});

test("querySessions filters by cwd, time window, limit and uses a bounded cache", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "mattskills-query-"));
  const now = Date.parse("2026-12-17T12:00:00.000Z");
  await writeFile(
    path.join(rootDir, "a.jsonl"),
    jsonl([
      { timestamp: "2026-12-17T11:55:00.000Z", type: "session_meta", payload: { id: "s-a", cwd: "C:\\Repo A" } },
      { timestamp: "2026-12-17T11:56:00.000Z", type: "event_msg", payload: { type: "task_started" } }
    ]),
    "utf8"
  );
  await writeFile(
    path.join(rootDir, "b.jsonl"),
    jsonl([
      { timestamp: "2026-12-15T11:55:00.000Z", type: "session_meta", payload: { id: "s-b", cwd: "C:\\Repo B" } }
    ]),
    "utf8"
  );
  clearSessionCache();
  const byCwd = await querySessions({ sessionsDir: rootDir, cwd: "c:\\repo a\\", cacheTtlMs: 0 });
  assert.deepEqual(byCwd.sessions.map((session) => session.sessionId), ["s-a"]);
  const recent = await querySessions({ sessionsDir: rootDir, sinceMinutes: 60, now, cacheTtlMs: 0 });
  assert.deepEqual(recent.sessions.map((session) => session.sessionId), ["s-a"]);
  const limited = await querySessions({ sessionsDir: rootDir, limit: 1, cacheTtlMs: 0 });
  assert.equal(limited.sessions.length, 1);
  const first = await querySessions({ sessionsDir: rootDir, cacheTtlMs: 60000, now });
  await writeFile(
    path.join(rootDir, "c.jsonl"),
    jsonl([{ timestamp: "2026-12-17T11:59:00.000Z", type: "session_meta", payload: { id: "s-c", cwd: "C:\\Repo C" } }]),
    "utf8"
  );
  const cached = await querySessions({ sessionsDir: rootDir, cacheTtlMs: 60000, now: now + 1000 });
  assert.equal(cached.scannedFiles, first.scannedFiles, "cached scan within TTL does not rescan");
  clearSessionCache();
  const rescanned = await querySessions({ sessionsDir: rootDir, cacheTtlMs: 60000, now: now + 1000 });
  assert.equal(rescanned.scannedFiles, first.scannedFiles + 1);
});
