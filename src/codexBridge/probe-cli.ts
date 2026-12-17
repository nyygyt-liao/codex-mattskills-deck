import { probeAppServer } from "./appServer.js";

const withTestThread = process.argv.includes("--with-test-thread");
const cwdIndex = process.argv.indexOf("--cwd");
const cwd = cwdIndex !== -1 ? process.argv[cwdIndex + 1] : undefined;

const result = await probeAppServer({
  createTestThread: withTestThread,
  ...(cwd === undefined ? {} : { cwd })
});

process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exitCode = result.available ? 0 : 1;
