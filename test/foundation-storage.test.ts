import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DATA_BOUNDARY, CONTRACTS_SCHEMA_VERSION, errorEnvelope, DomainError } from "../src/contracts/index.js";
import {
  readJsonWithRecovery,
  resolvePluginDataDir,
  updateJsonAtomic,
  writeJsonAtomic
} from "../src/storage/index.js";

test("plugin data dir honours explicit override and CODEX_HOME", () => {
  assert.equal(resolvePluginDataDir({ MATTSKILLS_DATA_DIR: "C:\\tmp\\data" }), path.resolve("C:\\tmp\\data"));
  const viaCodexHome = resolvePluginDataDir({ CODEX_HOME: "C:\\tmp\\codex-home" });
  assert.ok(viaCodexHome.startsWith(path.resolve("C:\\tmp\\codex-home")));
  assert.ok(viaCodexHome.includes("codex-mattskills-deck"));
});

test("JSON storage writes atomically, reads defaults and backs up corrupt files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mattskills-storage-"));
  const file = path.join(dir, "settings.json");
  const defaults = { a: 1, schemaVersion: 1 };
  const missing = await readJsonWithRecovery(file, defaults);
  assert.equal(missing.existed, false);
  assert.deepEqual(missing.value, defaults);

  await writeJsonAtomic(file, { a: 2, schemaVersion: 1 });
  const loaded = await readJsonWithRecovery(file, defaults);
  assert.equal(loaded.value.a, 2);
  assert.equal(loaded.existed, true);

  await updateJsonAtomic<{ a: number; schemaVersion: number }>(
    file,
    (current) => ({ ...current, a: current.a + 1 }),
    defaults
  );
  assert.equal((await readJsonWithRecovery(file, defaults)).value.a, 3);

  await writeFile(file, "{broken", "utf8");
  const recovered = await readJsonWithRecovery(file, defaults);
  assert.deepEqual(recovered.value, defaults);
  assert.ok(recovered.error);
  assert.ok(recovered.backupPath);
  const backups = (await readdir(dir)).filter((name) => name.includes(".corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(dir, backups[0] ?? ""), "utf8"), "{broken");
  await writeFile(file, JSON.stringify({ a: 2 }), "utf8");
  assert.equal((await readJsonWithRecovery<{ a: number }>(file, defaults, (v): v is { a: number } => false)).error?.includes("Schema"), true);
});

test("contracts expose serialisable envelopes and DomainError codes", () => {
  const serialised = JSON.stringify({
    schema: CONTRACTS_SCHEMA_VERSION,
    dataBoundary: DATA_BOUNDARY,
    envelope: errorEnvelope(new DomainError("READ_ONLY", "read only", { retryable: false }))
  });
  const parsed = JSON.parse(serialised) as { envelope: { error: { code: string } } };
  assert.equal(parsed.envelope.error.code, "READ_ONLY");
  assert.equal(errorEnvelope(new Error("boom")).error?.code, "UNKNOWN");
});
