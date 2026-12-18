import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";

export interface CodexAppServerOptions {
  command?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

export interface ThreadSummary {
  id: string;
  cwd: string | null;
  name: string | null;
  preview: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  status: string | null;
  ephemeral: boolean;
  path: string | null;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  cleanup?: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function mapThread(raw: unknown): ThreadSummary | null {
  if (!isRecord(raw)) return null;
  const id = stringOrNull(raw.id);
  if (id === null) return null;
  const status = stringOrNull(raw.status);
  return {
    id,
    cwd: stringOrNull(raw.cwd),
    name: stringOrNull(raw.name),
    preview: stringOrNull(raw.preview),
    createdAt: stringOrNull(raw.createdAt),
    updatedAt: stringOrNull(raw.updatedAt),
    status,
    ephemeral: raw.ephemeral === true,
    path: stringOrNull(raw.path)
  };
}

function describeRpcError(error: unknown): string {
  if (isRecord(error)) {
    const message = stringOrNull(error.message) ?? JSON.stringify(error);
    const code = typeof error.code === "number" || typeof error.code === "string" ? ` (code ${error.code})` : "";
    return `${message}${code}`;
  }
  return String(error);
}

/**
 * Minimal, short-lived JSON-RPC client for `codex app-server` (experimental).
 * The process is always closed by `close()`; no daemon or background process is kept.
 */
export class CodexAppServerClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private exited = false;
  private exitError: Error | null = null;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    options: { requestTimeoutMs: number }
  ) {
    this.child = child;
    this.requestTimeoutMs = options.requestTimeoutMs;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on("error", (error) => this.markExited(new Error(`Failed to start codex app-server: ${error.message}`)));
    child.on("exit", (code, signal) => {
      const detail = this.stderrTail.trim();
      this.markExited(
        new Error(
          `codex app-server exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail.slice(0, 400)}` : ""}`
        )
      );
    });
    child.stdin.on("error", () => {
      // EPIPE is surfaced through the exit/error handlers instead.
    });
  }

  static async connect(options: CodexAppServerOptions = {}): Promise<CodexAppServerClient> {
    const command = options.command ?? process.env.CODEX_CLI_PATH ?? "codex";
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const child = spawn(command, ["app-server"], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: useShell
    });
    const client = new CodexAppServerClient(child, {
      requestTimeoutMs: options.requestTimeoutMs ?? 15000
    });
    await client.initialize();
    return client;
  }

  get stderrExcerpt(): string {
    return this.stderrTail.trim().slice(0, 400);
  }

  private markExited(error: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.exitError = error;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.startsWith("{")) {
        try {
          const message: unknown = JSON.parse(line);
          if (isRecord(message) && typeof message.id === "number" && ("result" in message || "error" in message)) {
            const pending = this.pending.get(message.id);
            if (pending !== undefined) {
              this.pending.delete(message.id);
              clearTimeout(pending.timer);
              if ("error" in message && message.error !== undefined) {
                pending.reject(new Error(describeRpcError(message.error)));
              } else {
                pending.resolve(message.result);
              }
            }
          }
        } catch {
          // Non-JSON log lines on stdout are ignored.
        }
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private request(method: string, params: unknown, timeoutMs = this.requestTimeoutMs, signal?: AbortSignal): Promise<unknown> {
    if (this.exited) {
      return Promise.reject(this.exitError ?? new Error("codex app-server is not running"));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new Error(`codex app-server request cancelled: ${method}`));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      let cleanup: (() => void) | undefined;
      if (signal !== undefined) {
        const onAbort = (): void => {
          const pending = this.pending.get(id);
          if (pending !== undefined) {
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.cleanup?.();
            pending.reject(new Error(`codex app-server request cancelled: ${method}`));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, { resolve, reject, timer, ...(cleanup === undefined ? {} : { cleanup }) });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        cleanup?.();
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private notify(method: string, params?: unknown): void {
    if (this.exited) return;
    const notification = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    this.child.stdin.write(`${JSON.stringify(notification)}\n`);
  }

  private async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "mattskills-deck", title: "MattSkills Deck", version: "0.1.0" },
      capabilities: { experimentalApi: true }
    });
    this.notify("initialized");
  }

  async listThreads(params: { limit?: number; cwd?: string; sortKey?: string; signal?: AbortSignal } = {}): Promise<ThreadSummary[]> {
    const result = await this.request("thread/list", {
      limit: params.limit ?? 10,
      cwd: params.cwd,
      sortKey: params.sortKey ?? "updated_at",
      sortDirection: "desc"
    }, this.requestTimeoutMs, params.signal);
    if (!isRecord(result) || !Array.isArray(result.data)) {
      return [];
    }
    return result.data.map(mapThread).filter((thread): thread is ThreadSummary => thread !== null);
  }

  async startThread(params: { cwd?: string; ephemeral?: boolean; signal?: AbortSignal }): Promise<ThreadSummary> {
    const result = await this.request("thread/start", {
      cwd: params.cwd,
      ephemeral: params.ephemeral ?? true
    }, this.requestTimeoutMs, params.signal);
    const thread = isRecord(result) ? mapThread(result.thread) : null;
    if (thread === null) {
      throw new Error("thread/start returned no thread summary.");
    }
    return thread;
  }

  async deleteThread(threadId: string, signal?: AbortSignal): Promise<void> {
    await this.request("thread/delete", { threadId }, this.requestTimeoutMs, signal);
  }

  async archiveThread(threadId: string, signal?: AbortSignal): Promise<void> {
    await this.request("thread/archive", { threadId }, this.requestTimeoutMs, signal);
  }

  async readThread(threadId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const result = await this.request("thread/read", { threadId, includeTurns: false }, this.requestTimeoutMs, signal);
    return isRecord(result) ? result : {};
  }

  async renameThread(threadId: string, name: string, signal?: AbortSignal): Promise<void> {
    if (name.trim().length === 0) throw new Error("Thread name must not be empty.");
    await this.request("thread/name/set", { threadId, name: name.trim() }, this.requestTimeoutMs, signal);
  }

  async close(): Promise<void> {
    this.markExited(new Error("codex app-server client closed"));
    if (this.child.exitCode !== null || this.child.killed) {
      return;
    }
    try {
      this.child.stdin.end();
    } catch {
      // Ignore EPIPE on shutdown.
    }
    const waitExit = async (ms: number): Promise<boolean> => {
      if (this.child.exitCode !== null) return true;
      const timeout = new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        timer.unref?.();
      });
      return Promise.race([once(this.child, "exit").then(() => true as const), timeout]);
    };
    if (await waitExit(1000)) return;
    this.child.kill();
    await waitExit(1500);
  }
}

export interface AppServerProbeOptions {
  cwd?: string;
  limit?: number;
  createTestThread?: boolean;
  command?: string;
  timeoutMs?: number;
}

export interface AppServerProbeResult {
  available: boolean;
  codexCommand: string;
  durationMs: number;
  initialized: boolean;
  threadCount: number | null;
  threads: ThreadSummary[];
  testThread?: {
    id: string;
    ephemeral: boolean;
    created: boolean;
    cleanedUp: boolean;
    cleanupMethod: "thread/delete" | "thread/archive" | null;
    cleanupError?: string;
  };
  error?: string;
  dataTrust: "local-codex-app-server";
}

/**
 * One-shot capability probe. When `createTestThread` is true, the temporary thread is
 * always deleted (or archived as a fallback) before returning.
 */
export async function probeAppServer(options: AppServerProbeOptions = {}): Promise<AppServerProbeResult> {
  const startedAt = Date.now();
  const codexCommand = options.command ?? process.env.CODEX_CLI_PATH ?? "codex";
  const base = {
    codexCommand,
    initialized: false,
    threadCount: null as number | null,
    threads: [] as ThreadSummary[],
    dataTrust: "local-codex-app-server" as const
  };

  let client: CodexAppServerClient | null = null;
  try {
    client = await CodexAppServerClient.connect({
      command: options.command,
      requestTimeoutMs: options.timeoutMs ?? 15000
    });
    base.initialized = true;
    const threads = await client.listThreads({ limit: options.limit ?? 5 });
    base.threads = threads;
    base.threadCount = threads.length;

    if (options.createTestThread === true) {
      const cwd = options.cwd ?? process.cwd();
      // Use a real (persisted) thread so the cleanup path is actually exercised.
      const created = await client.startThread({ cwd, ephemeral: false });
      const testThread: NonNullable<AppServerProbeResult["testThread"]> = {
        id: created.id,
        ephemeral: created.ephemeral,
        created: true,
        cleanedUp: false,
        cleanupMethod: null
      };
      try {
        await client.deleteThread(created.id);
        const remaining = await client.listThreads({ limit: 100 });
        if (remaining.some((thread) => thread.id === created.id)) {
          testThread.cleanupError = "thread/delete succeeded but the thread is still listed.";
        } else {
          testThread.cleanedUp = true;
          testThread.cleanupMethod = "thread/delete";
        }
      } catch (deleteError) {
        try {
          await client.archiveThread(created.id);
          testThread.cleanedUp = true;
          testThread.cleanupMethod = "thread/archive";
        } catch (archiveError) {
          testThread.cleanupError = `delete failed: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}; archive failed: ${archiveError instanceof Error ? archiveError.message : String(archiveError)}`;
        }
      }
      return {
        ...base,
        available: true,
        durationMs: Date.now() - startedAt,
        testThread
      };
    }

    return {
      ...base,
      available: true,
      durationMs: Date.now() - startedAt
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const stderr = client?.stderrExcerpt;
    return {
      ...base,
      available: false,
      durationMs: Date.now() - startedAt,
      error: stderr && !detail.includes(stderr) ? `${detail} | stderr: ${stderr}` : detail
    };
  } finally {
    if (client !== null) {
      await client.close();
    }
  }
}
