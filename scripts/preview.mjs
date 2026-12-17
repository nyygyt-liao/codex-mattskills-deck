import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = path.join(root, "dist", "ui", "page.html");
const port = Number.parseInt(process.env.PORT ?? "4173", 10);

let html;
try {
  html = await readFile(htmlPath, "utf8");
} catch {
  console.error("dist/ui/page.html is missing. Run `npm run build` first.");
  process.exit(1);
}

const server = createServer((request, response) => {
  if (request.url === "/" || request.url === "/index.html" || request.url?.startsWith("/?")) {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store"
    });
    response.end(html);
    return;
  }
  response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  response.end("Not found");
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  console.log(`MattSkills Deck browser preview: http://127.0.0.1:${actualPort}/`);
  console.log("Preview mode uses sample sessions and never calls message.send or codex app-server.");
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
