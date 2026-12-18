import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DICTIONARIES,
  LANGUAGES,
  createTranslator,
  missingTranslationKeys,
  translate,
  type I18nKey
} from "../src/i18n/index.js";
import {
  BASELINE_CODEX_VERSION,
  checkCompatibility,
  checkForUpdates,
  compareSemver,
  migrateData,
  parseSemver,
  PLUGIN_VERSION
} from "../src/update/index.js";
import { verifyPackage } from "../scripts/verify-package.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("i18n dictionaries cover every key in both languages and fall back safely", () => {
  for (const language of LANGUAGES) {
    assert.deepEqual(missingTranslationKeys(language), []);
    assert.ok(Object.keys(DICTIONARIES[language]).length >= 90);
  }
  assert.notEqual(translate("zh-CN", "nav.tasks"), translate("en-US", "nav.tasks"));
  const translator = createTranslator("en-US");
  assert.equal(translator.t("nav.skills"), "Skills");
  assert.equal(translator.t("missing.key" as I18nKey), "missing.key");
  assert.deepEqual(translator.missing, ["missing.key"]);
  const zh = createTranslator("zh-CN");
  assert.equal(zh.t("action.injectNew"), "注入新会话草稿");
});

test("update compatibility, migration and explicit update check never auto-install or throw", async () => {
  const parsed = parseSemver("v0.178.0-alpha.5");
  assert.ok(parsed);
  assert.equal(parsed?.minor, 178);
  assert.equal(parseSemver("not-a-version"), null);
  assert.equal(compareSemver(parseSemver("0.178.0") ?? parsed, parsed), 1);
  const compatible = checkCompatibility({ codexVersion: BASELINE_CODEX_VERSION, capabilities: { messageSend: true, appServer: true, sessionJsonl: true } });
  assert.equal(compatible.status, "compatible");
  assert.equal(compatible.contractsSchemaVersion, 1);
  const degraded = checkCompatibility({ codexVersion: BASELINE_CODEX_VERSION, capabilities: { messageSend: false } });
  assert.equal(degraded.status, "degraded");
  assert.ok(degraded.fallbacks.some((text) => text.includes("复制")));
  assert.equal(checkCompatibility({ codexVersion: "0.100.0" }).status, "incompatible");
  assert.equal(checkCompatibility({}).status, "unknown");

  const local = await checkForUpdates();
  assert.equal(local.checked, false);
  assert.equal(local.autoInstall, false);
  assert.equal(local.currentVersion, PLUGIN_VERSION);
  const insecure = await checkForUpdates({ endpoint: "http://example.com/update.json" });
  assert.equal(insecure.checked, false);
  assert.match(insecure.error ?? "", /https/);
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ version: "9.9.9", url: "https://example.com/download" }) });
  const newer = await checkForUpdates({ endpoint: "https://example.com/update.json", fetcher: fakeFetch });
  assert.equal(newer.checked, true);
  assert.equal(newer.updateAvailable, true);
  assert.equal(newer.autoInstall, false);
  const failing = await checkForUpdates({ endpoint: "https://example.com/update.json", fetcher: async () => { throw new Error("offline"); } });
  assert.equal(failing.checked, true);
  assert.ok(failing.error);

  const migrated = migrateData({ schemaVersion: 0, backend: "gitlab", refreshIntervalSec: 42 }, 0);
  assert.equal(migrated.version, 1);
  assert.deepEqual(migrated.applied, [1]);
  assert.equal((migrated.value as { backend: string }).backend, "gitlab");
  assert.throws(() => migrateData({}, 99), /migration path/i);
});

test("package verification and local source packaging exclude dist, node_modules and secrets", async () => {
  const verification = await verifyPackage(root);
  assert.equal(verification.ok, true, verification.errors.join("\n"));
  assert.ok(verification.files.includes("CHANGELOG.md"));
  assert.ok(verification.files.includes("src/server/createServer.ts"));
  assert.ok(!verification.files.some((file: string) => file.startsWith("dist/") || file.startsWith("node_modules/")));

  const out = await mkdtemp(path.join(os.tmpdir(), "mattskills-package-"));
  execFileSync(process.execPath, [path.join(root, "scripts", "package-local.mjs"), "--out", out], { cwd: root, encoding: "utf8", windowsHide: true });
  const entries = await readdir(out);
  assert.equal(entries.length, 1);
  const pkgDir = path.join(out, entries[0] ?? "");
  const manifest = JSON.parse(await readFile(path.join(pkgDir, "package-manifest.json"), "utf8")) as { name: string; version: string; files: Array<{ path: string; sha256: string }> };
  assert.equal(manifest.name, "codex-mattskills-deck");
  assert.equal(manifest.version, PLUGIN_VERSION);
  assert.ok(manifest.files.some((file) => file.path === "src/server/createServer.ts"));
  assert.ok(!manifest.files.some((file) => file.path.startsWith("dist/") || file.path.startsWith("node_modules/")));
  const distExists = await stat(path.join(pkgDir, "dist")).then(() => true, () => false);
  const modulesExists = await stat(path.join(pkgDir, "node_modules")).then(() => true, () => false);
  assert.equal(distExists, false);
  assert.equal(modulesExists, false);
});
