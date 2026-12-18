import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPackage } from "./verify-package.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outRoot = outIndex !== -1 && args[outIndex + 1] ? path.resolve(args[outIndex + 1]) : path.join(root, ".artifacts");

const verification = await verifyPackage(root);
if (!verification.ok) {
  console.error("Package verification failed:\n" + verification.errors.join("\n"));
  process.exit(1);
}
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const target = path.join(outRoot, `codex-mattskills-deck-${pkg.version}`);
await mkdir(target, { recursive: true });
const manifest = [];
for (const relative of verification.files) {
  const destination = path.join(target, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(path.join(root, relative), destination);
  const content = await readFile(destination);
  manifest.push({ path: relative, bytes: content.byteLength, sha256: createHash("sha256").update(content).digest("hex") });
}
await writeFile(path.join(target, "package-manifest.json"), `${JSON.stringify({ name: pkg.name, version: pkg.version, files: manifest }, null, 2)}\n`, "utf8");
console.log(`Local source package written to ${target}`);
console.log(`Files: ${manifest.length}. dist/ and node_modules/ are intentionally excluded; run npm ci && npm run install:local after extracting.`);
