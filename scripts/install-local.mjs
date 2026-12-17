import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--no-build");
const withTestThread = args.has("--probe-test-thread");

function run(command, commandArgs, options = {}) {
  console.log(`\n$ ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, {
    cwd: root,
    stdio: "inherit",
    env: process.env,
    ...options
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with code ${String(result.status)}`);
  }
}

if (!skipBuild) {
  run(process.execPath, [path.join(root, "scripts", "build.mjs")]);
}

const codexCommand = process.env.CODEX_CLI_PATH ?? "codex";
run(codexCommand, ["plugin", "marketplace", "add", root]);
run(codexCommand, ["plugin", "add", "codex-mattskills-deck@mattskills-local"]);

if (withTestThread) {
  console.log("\n# Optional app-server probe with a temporary thread (cleaned up automatically)");
  run(process.execPath, [
    "--import",
    "tsx",
    path.join(root, "src", "codexBridge", "probe-cli.ts"),
    "--with-test-thread",
    "--cwd",
    root
  ]);
}

console.log("\nInstalled. Restart the Codex desktop app, then open MattSkills Deck from the sidebar or a thread's right panel.");
