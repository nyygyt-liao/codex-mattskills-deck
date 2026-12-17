import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createMcpServer } from "./createServer.js";

serveStdio(() => createMcpServer());
