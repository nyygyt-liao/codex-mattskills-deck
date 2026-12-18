import assert from "node:assert/strict";
import test from "node:test";
import {
  DATA_BOUNDARY,
  DomainError,
  type ErrorCode,
  type IssueListFilter
} from "../src/contracts/index.js";
import {
  GitLabTracker,
  classifyGlabError,
  computeIssueFingerprint,
  createGitLabTracker,
  detectGitLabCapabilities,
  extractAcceptance,
  inferIssueKind,
  inferIssueStatus,
  normalizeIssueIid,
  parseGitLabRemote,
  parseGitRemote,
  redactSecrets,
  replaceAcceptanceSection,
  type CommandRequest,
  type CommandResult,
  type CommandRunner
} from "../src/tracker/gitlab/index.js";

function jsonOk(value: unknown): CommandResult {
  return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" };
}

function textOk(stdout = ""): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

const HTTP_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable"
};

function apiError(status: number, detail?: string): CommandResult {
  const text = HTTP_TEXT[status] ?? "Error";
  return {
    exitCode: 1,
    stdout: "",
    stderr: detail ?? `glab: ${status} ${text} (HTTP ${status})`
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function defaultProject(): Record<string, unknown> {
  return {
    id: 4242,
    path_with_namespace: "group/demo",
    web_url: "https://gitlab.example.com/group/demo",
    default_branch: "main",
    archived: false,
    permissions: {
      project_access: { access_level: 30 },
      group_access: { access_level: 40 }
    }
  };
}

function rawIssue(overrides: Record<string, unknown> & { iid: number }): Record<string, unknown> {
  return {
    id: 90000 + overrides.iid,
    project_id: 4242,
    title: `Issue ${overrides.iid}`,
    description: "",
    state: "opened",
    labels: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    web_url: `https://gitlab.example.com/group/demo/-/issues/${overrides.iid}`,
    ...overrides
  };
}

function ok(stdout: unknown): CommandResult | null {
  return jsonOk(stdout);
}

interface FakeApiCall {
  method: string;
  endpoint: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  hostname: string | null;
  headers: string[];
  usesJsonInput: boolean;
  request: CommandRequest;
}

interface FakeGitLabOptions {
  installed?: boolean;
  authenticated?: boolean;
  tokenScopes?: string[] | null;
  project?: Record<string, unknown> | null;
  issues?: Array<Record<string, unknown>>;
  notes?: Record<string, Array<Record<string, unknown>>>;
  links?: Record<string, Array<Record<string, unknown>>>;
  labels?: Array<Record<string, unknown>>;
  gitRemote?: string | null;
  repoView?: Record<string, unknown> | null;
  linksUnavailable?: boolean;
  labelsUnavailable?: boolean;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parsePositiveInt(value: string | null, fallback: number): number {
  if (value === null || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseIntNullable(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function parseApiRequest(request: CommandRequest): FakeApiCall {
  const args = request.args;
  let method = "GET";
  let endpoint: string | null = null;
  let hostname: string | null = null;
  const headers: string[] = [];
  let usesJsonInput = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--method") {
      method = (args[index + 1] ?? "GET").toUpperCase();
      index += 1;
    } else if (arg === "--hostname") {
      hostname = args[index + 1] ?? null;
      index += 1;
    } else if (arg === "--header") {
      headers.push(args[index + 1] ?? "");
      index += 1;
    } else if (arg === "--input") {
      usesJsonInput = (args[index + 1] ?? "") === "-";
      index += 1;
    } else if (arg.startsWith("--")) {
      // Ignore other glab flags not used by this implementation.
    } else if (endpoint === null) {
      endpoint = arg;
    }
  }
  if (endpoint === null) throw new Error("fake glab: missing api endpoint");
  const normalizedEndpoint = endpoint.replace(/^\/+/, "");
  const queryIndex = normalizedEndpoint.indexOf("?");
  const path = queryIndex === -1 ? normalizedEndpoint : normalizedEndpoint.slice(0, queryIndex);
  const query = new URLSearchParams(queryIndex === -1 ? "" : normalizedEndpoint.slice(queryIndex + 1));
  let body: unknown;
  if (request.stdin !== undefined && request.stdin.trim().length > 0) {
    body = JSON.parse(request.stdin) as unknown;
  }
  return {
    method,
    endpoint: normalizedEndpoint,
    path,
    query,
    body,
    hostname,
    headers,
    usesJsonInput,
    request
  };
}

class FakeGitLab implements CommandRunner {
  readonly requests: CommandRequest[] = [];
  readonly calls: FakeApiCall[] = [];
  installed: boolean;
  authenticated: boolean;
  tokenScopes: string[] | null;
  project: Record<string, unknown> | null;
  issues: Array<Record<string, unknown>>;
  notesByIid: Record<string, Array<Record<string, unknown>>>;
  linksByIid: Record<string, Array<Record<string, unknown>>>;
  labels: Array<Record<string, unknown>>;
  gitRemote: string | null;
  repoView: Record<string, unknown> | null;
  linksUnavailable: boolean;
  labelsUnavailable: boolean;
  onApi: ((call: FakeApiCall) => CommandResult | null) | null = null;
  private nextIid: number;
  private nextNoteId = 7000;
  private nextLinkId = 5000;
  private clockTick = 0;

  constructor(options: FakeGitLabOptions = {}) {
    this.installed = options.installed ?? true;
    this.authenticated = options.authenticated ?? true;
    this.tokenScopes = options.tokenScopes ?? null;
    this.project = options.project === undefined ? defaultProject() : options.project === null ? null : clone(options.project);
    this.issues = clone(options.issues ?? []);
    this.notesByIid = clone(options.notes ?? {});
    this.linksByIid = clone(options.links ?? {});
    this.labels = clone(options.labels ?? [{ id: 1, name: "bug" }, { id: 2, name: "status::ready" }]);
    this.gitRemote = options.gitRemote ?? null;
    this.repoView = options.repoView === undefined || options.repoView === null ? null : clone(options.repoView);
    this.linksUnavailable = options.linksUnavailable ?? false;
    this.labelsUnavailable = options.labelsUnavailable ?? false;
    this.nextIid = this.issues.reduce((max, issue) => Math.max(max, parseIntNullable(issue.iid) ?? 0), 0) + 1;
  }

  async run(request: CommandRequest): Promise<CommandResult> {
    this.requests.push({ ...request, args: [...request.args] });
    if (request.command === "git") {
      if (request.args[0] === "remote" && request.args[1] === "get-url") {
        if (this.gitRemote !== null) return textOk(`${this.gitRemote}\n`);
        return { exitCode: 128, stdout: "", stderr: "error: No such remote 'origin'" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected git command" };
    }
    if (request.command !== "glab") {
      return { exitCode: 127, stdout: "", stderr: `unexpected command: ${request.command}` };
    }
    const args = request.args;
    if (args[0] === "--version") {
      if (!this.installed) {
        return { exitCode: 127, stdout: "", stderr: "spawn glab ENOENT", spawnErrorCode: "ENOENT" };
      }
      return textOk("glab 1.50.0 (2025-01-01)\n");
    }
    if (args[0] === "auth" && args[1] === "status") {
      return this.authenticated
        ? textOk("Logged in to gitlab.example.com as tester\n")
        : { exitCode: 1, stdout: "", stderr: "not logged in to any GitLab hosts\n" };
    }
    if (args[0] === "repo" && args[1] === "view") {
      if (this.repoView !== null) return textOk(JSON.stringify(this.repoView));
      return { exitCode: 1, stdout: "", stderr: "fatal: not a git repository" };
    }
    if (args[0] === "api") {
      const call = parseApiRequest(request);
      this.calls.push(call);
      if (this.onApi !== null) {
        const custom = this.onApi(call);
        if (custom !== null) return custom;
      }
      return this.routeApi(call);
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected glab args: ${args.join(" ")}` };
  }

  private projectMatches(ident: string | undefined): boolean {
    if (this.project === null || ident === undefined) return false;
    return ident === String(this.project.id) || ident === this.project.path_with_namespace;
  }

  private nextTimestamp(): string {
    const stamp = new Date(Date.UTC(2030, 0, 1, 0, 0, this.clockTick)).toISOString();
    this.clockTick += 1;
    return stamp;
  }

  private findIssue(iid: string): Record<string, unknown> | undefined {
    return this.issues.find((issue) => String(issue.iid) === iid);
  }

  private paginate<T>(items: T[], query: URLSearchParams): T[] {
    const page = parsePositiveInt(query.get("page"), 1);
    const perPage = parsePositiveInt(query.get("per_page"), 20);
    const start = (page - 1) * perPage;
    return items.slice(start, start + perPage);
  }

  private routeApi(call: FakeApiCall): CommandResult {
    const segments = call.path.split("/").filter((segment) => segment.length > 0).map(safeDecode);
    const first = segments[0];
    const second = segments[1];
    const third = segments[2];
    const fourth = segments[3];
    const fifth = segments[4];
    const sixth = segments[5];

    if (call.method === "GET" && segments.length === 1 && first === "user") {
      if (!this.authenticated) return apiError(401);
      return jsonOk({ id: 1, username: "tester", name: "Test User" });
    }
    if (call.method === "GET" && segments.length === 2 && first === "personal_access_tokens" && second === "self") {
      if (this.tokenScopes === null) return apiError(404);
      return jsonOk({ scopes: this.tokenScopes, active: true });
    }
    if (first !== "projects") return apiError(404);
    if (segments.length === 2 && call.method === "GET") {
      if (!this.projectMatches(second) || this.project === null) return apiError(404, "glab: 404 Project Not Found (HTTP 404)");
      return jsonOk(clone(this.project));
    }
    if (!this.projectMatches(second) || this.project === null) return apiError(404);
    const projectId = String(this.project.id);

    if (segments.length === 3 && third === "labels" && call.method === "GET") {
      if (this.labelsUnavailable) return apiError(404);
      return jsonOk(clone(this.paginate(this.labels, call.query)));
    }

    if (segments.length === 3 && third === "issues") {
      if (call.method === "GET") {
        const state = call.query.get("state");
        let list = this.issues.filter((issue) => {
          if (state === "opened" || state === "open") return issue.state === "opened" || issue.state === "open";
          if (state === "closed") return issue.state === "closed";
          return true;
        });
        const labelsParam = call.query.get("labels");
        if (labelsParam !== null && labelsParam.trim().length > 0) {
          const wanted = labelsParam.split(",").map((label) => label.trim()).filter((label) => label.length > 0);
          list = list.filter((issue) => {
            const issueLabels = Array.isArray(issue.labels)
              ? issue.labels.filter((entry): entry is string => typeof entry === "string")
              : [];
            return wanted.every((label) => issueLabels.includes(label));
          });
        }
        const search = call.query.get("search");
        if (search !== null && search.length > 0) {
          const needle = search.toLowerCase();
          list = list.filter((issue) =>
            `${String(issue.title ?? "")}\n${String(issue.description ?? "")}`.toLowerCase().includes(needle)
          );
        }
        return jsonOk(clone(this.paginate(list, call.query)));
      }
      if (call.method === "POST") {
        if (!isRecordBody(call.body)) return apiError(400);
        if (typeof call.body.title !== "string" || call.body.title.trim().length === 0) return apiError(422);
        const iid = this.nextIid;
        this.nextIid += 1;
        const timestamp = this.nextTimestamp();
        const issue: Record<string, unknown> = {
          id: 90000 + iid,
          project_id: this.project.id,
          iid,
          title: call.body.title,
          description: typeof call.body.description === "string" ? call.body.description : "",
          state: "opened",
          labels: extractBodyLabels(call.body.labels),
          created_at: timestamp,
          updated_at: timestamp,
          web_url: `${String(this.project.web_url ?? `https://gitlab.example.com/${String(this.project.path_with_namespace)}`)}/-/issues/${iid}`
        };
        this.issues.push(issue);
        return jsonOk(clone(issue));
      }
    }

    if (segments.length >= 4 && third === "issues" && fourth !== undefined) {
      const iid = fourth;
      const issue = this.findIssue(iid);
      if (segments.length === 4) {
        if (issue === undefined) return apiError(404);
        if (call.method === "GET") return jsonOk(clone(issue));
        if (call.method === "PUT") {
          if (!isRecordBody(call.body)) return apiError(400);
          if (typeof call.body.title === "string") issue.title = call.body.title;
          if (typeof call.body.description === "string") issue.description = call.body.description;
          if (call.body.labels !== undefined) issue.labels = extractBodyLabels(call.body.labels);
          if (call.body.state_event === "close") issue.state = "closed";
          else if (call.body.state_event === "reopen") issue.state = "opened";
          issue.updated_at = this.nextTimestamp();
          return jsonOk(clone(issue));
        }
      }
      if (segments.length === 5 && fifth === "notes") {
        if (issue === undefined) return apiError(404);
        const notes = this.notesByIid[iid] ?? [];
        if (call.method === "GET") {
          return jsonOk(clone(this.paginate(notes, call.query)));
        }
        if (call.method === "POST") {
          if (!isRecordBody(call.body) || typeof call.body.body !== "string") return apiError(422);
          const timestamp = this.nextTimestamp();
          const note: Record<string, unknown> = {
            id: this.nextNoteId,
            body: call.body.body,
            author: { username: "tester", name: "Test User" },
            system: false,
            created_at: timestamp,
            updated_at: timestamp
          };
          this.nextNoteId += 1;
          if (this.notesByIid[iid] === undefined) this.notesByIid[iid] = [];
          this.notesByIid[iid]?.push(note);
          return jsonOk(clone(note));
        }
      }
      if (segments.length === 5 && fifth === "links") {
        if (issue === undefined) return apiError(404);
        if (call.method === "GET") {
          if (this.linksUnavailable) return apiError(404);
          return jsonOk(clone(this.linksByIid[iid] ?? []));
        }
        if (call.method === "POST") {
          if (!isRecordBody(call.body)) return apiError(400);
          const targetIid = parseIntNullable(call.body.target_issue_iid);
          if (targetIid === null) return apiError(422);
          const target = this.findIssue(String(targetIid));
          if (target === undefined) return apiError(404);
          const linkType = typeof call.body.link_type === "string" ? call.body.link_type : "relates_to";
          const linkId = this.nextLinkId;
          this.nextLinkId += 1;
          const makeLink = (source: Record<string, unknown>, destination: Record<string, unknown>, type: string): Record<string, unknown> => ({
            issue_link_id: linkId,
            link_type: type,
            source_issue: { id: source.id, iid: source.iid, title: source.title },
            target_issue: { id: destination.id, iid: destination.iid, title: destination.title }
          });
          const link = makeLink(issue, target, linkType);
          const reverseType = linkType === "blocks" ? "is_blocked_by" : linkType === "is_blocked_by" ? "blocks" : linkType;
          const reverse = makeLink(target, issue, reverseType);
          if (this.linksByIid[iid] === undefined) this.linksByIid[iid] = [];
          if (this.linksByIid[String(targetIid)] === undefined) this.linksByIid[String(targetIid)] = [];
          this.linksByIid[iid]?.push(link);
          this.linksByIid[String(targetIid)]?.push(reverse);
          return jsonOk(clone(link));
        }
      }
      if (segments.length === 6 && fifth === "links" && sixth !== undefined && call.method === "DELETE") {
        if (issue === undefined) return apiError(404);
        let removed = false;
        for (const key of Object.keys(this.linksByIid)) {
          const list = this.linksByIid[key] ?? [];
          const remaining = list.filter((item) => String(item.issue_link_id) !== sixth);
          if (remaining.length !== list.length) {
            removed = true;
            this.linksByIid[key] = remaining;
          }
        }
        if (!removed) return apiError(404);
        return textOk("");
      }
      if (projectId.length === 0) return apiError(404);
    }
    return apiError(404);
  }
}

function isRecordBody(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBodyLabels(value: unknown): string[] {
  if (typeof value === "string") {
    return value.split(",").map((label) => label.trim()).filter((label) => label.length > 0);
  }
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string").map((label) => label.trim()).filter(Boolean);
  }
  return [];
}

function makeTracker(fake: FakeGitLab, overrides: Partial<ConstructorParameters<typeof GitLabTracker>[0]> = {}): GitLabTracker {
  return createGitLabTracker({
    runner: fake,
    project: "4242",
    timeoutMs: 2000,
    ...overrides
  });
}

async function rejectsDomain(promise: Promise<unknown>, code: ErrorCode, pattern?: RegExp): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof DomainError, `expected DomainError, got ${String(error)}`);
    assert.equal(error.code, code);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return error;
  }
  assert.fail(`expected DomainError ${code}`);
}

function writeCalls(fake: FakeGitLab): FakeApiCall[] {
  return fake.calls.filter((call) => call.method !== "GET");
}

test("redaction, remote parsing and acceptance helpers are defensive", () => {
  const secretText = [
    "glab: 401 Unauthorized (HTTP 401)",
    "token glpat-SECRETSECRET123",
    "https://oauth2:urlpassword@gitlab.example.com/group/proj.git",
    "Authorization: Bearer bearer-secret-456",
    "private_token=query-secret-789",
    "GITLAB_TOKEN=env-secret-000"
  ].join(" ");
  const redacted = redactSecrets(secretText);
  for (const secret of ["SECRETSECRET123", "urlpassword", "bearer-secret-456", "query-secret-789", "env-secret-000"]) {
    assert.equal(redacted.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /401 Unauthorized/);

  const https = parseGitRemote("https://oauth2:secret@gitlab.example.com/group/sub/proj.git", "https://gitlab.example.com");
  assert.equal(https.platform, "gitlab");
  assert.equal(https.host, "gitlab.example.com");
  assert.equal(https.projectPath, "group/sub/proj");
  assert.equal(https.webUrl, "https://gitlab.example.com/group/sub/proj");
  assert.equal(https.webUrl?.includes("secret"), false);
  assert.equal(https.webUrl?.includes("oauth2"), false);

  const ssh = parseGitRemote("git@gitlab.com:group/proj.git");
  assert.equal(ssh.platform, "gitlab");
  assert.equal(ssh.projectPath, "group/proj");
  assert.equal(ssh.webUrl, "https://gitlab.com/group/proj");

  const mismatched = parseGitRemote("git@gitlab.com:group/proj.git", "https://gitlab.example.com");
  assert.equal(mismatched.platform, "other");
  assert.equal(mismatched.projectPath, "group/proj");
  assert.equal(parseGitLabRemote("git@gitlab.com:group/proj.git", "https://gitlab.example.com"), null);
  assert.equal(parseGitRemote("https://github.com/org/repo.git").platform, "github");
  assert.equal(parseGitRemote("git@bitbucket.org:org/repo.git").platform, "bitbucket");
  assert.equal(parseGitRemote("C:\\repos\\demo").platform, "local");
  assert.equal(parseGitRemote("\\\\server\\share\\demo").platform, "local");
  assert.equal(parseGitRemote("").platform, "other");

  assert.equal(normalizeIssueIid("#0042"), "42");
  assert.equal(normalizeIssueIid("!7"), "7");
  assert.throws(() => normalizeIssueIid("abc"), (error: unknown) => error instanceof DomainError && error.code === "VALIDATION");
  assert.throws(() => normalizeIssueIid("0"), (error: unknown) => error instanceof DomainError && error.code === "VALIDATION");

  const markdown = "# Title\r\n\r\n## 验收标准\r\n- [ ] 第一项\r\n- [x] 第二项\r\n\r\n## Notes\r\nkeep me";
  assert.deepEqual(extractAcceptance(markdown), ["第一项", "第二项"]);
  const replaced = replaceAcceptanceSection(markdown, ["新项一", "新项二"]);
  assert.deepEqual(extractAcceptance(replaced), ["新项一", "新项二"]);
  assert.ok(replaced.includes("## Notes\r\nkeep me"));
  assert.ok(replaced.includes("\r\n"));
  const cleared = replaceAcceptanceSection(replaced, []);
  assert.deepEqual(extractAcceptance(cleared), []);
  assert.equal(cleared.includes("验收标准"), false);
  assert.ok(cleared.includes("## Notes\r\nkeep me"));
  const appended = replaceAcceptanceSection("Plain body", ["One"]);
  assert.equal(appended, "Plain body\n\n## 验收标准\n- [ ] One");
  assert.deepEqual(extractAcceptance(appended), ["One"]);

  assert.equal(inferIssueStatus("closed", ["status::ready"]), "closed");
  assert.equal(inferIssueStatus("open", ["status::in-progress"]), "in_progress");
  assert.equal(inferIssueStatus("open", ["status::ready"], ["9"]), "blocked");
  assert.equal(inferIssueStatus("open", ["blocked"]), "blocked");
  assert.equal(inferIssueKind(["kind::explore-map"]), "explore-map");
  assert.equal(inferIssueKind(["map"]), "map");
  assert.equal(inferIssueKind(["bug"]), "issue");
});

test("glab errors map to contract codes with retry hints and redaction", () => {
  const cases: Array<[string, ErrorCode, boolean]> = [
    ["glab: 401 Unauthorized (HTTP 401)", "AUTH_REQUIRED", false],
    ["glab: 403 Forbidden (HTTP 403)", "FORBIDDEN", false],
    ["glab: 404 Project Not Found (HTTP 404)", "NOT_FOUND", false],
    ["glab: 409 Conflict (HTTP 409)", "CONFLICT", false],
    ["glab: 422 Unprocessable Entity (HTTP 422)", "VALIDATION", false],
    ["glab: 502 Bad Gateway (HTTP 502)", "NETWORK", true],
    ["dial tcp 10.0.0.5:443: connect: connection refused", "NETWORK", true],
    ["weird unexpected failure", "UNKNOWN", false]
  ];
  for (const [stderr, code, retryable] of cases) {
    const error = classifyGlabError({ stderr, exitCode: 1, context: "GET projects/1/issues" });
    assert.equal(error.code, code, stderr);
    assert.equal(error.retryable, retryable, stderr);
  }
  const rate = classifyGlabError({
    stderr: "glab: 429 Too Many Requests (HTTP 429)\nRetry-After: 30",
    exitCode: 1
  });
  assert.equal(rate.code, "RATE_LIMITED");
  assert.equal(rate.retryable, true);
  assert.equal(rate.details?.retryAfterSeconds, 30);
  assert.equal(rate.details?.httpStatus, 429);

  const timeout = classifyGlabError({ timedOut: true });
  assert.equal(timeout.code, "TIMEOUT");
  assert.equal(timeout.retryable, true);
  assert.equal(classifyGlabError({ cancelled: true }).code, "CANCELLED");
  assert.equal(classifyGlabError({ spawnErrorCode: "ENOENT", stderr: "spawn glab ENOENT" }).code, "UNKNOWN");
  assert.match(classifyGlabError({ spawnErrorCode: "ENOENT" }).message, /glab CLI/);

  const secretError = classifyGlabError({
    stderr: "glab: 401 Unauthorized (HTTP 401) token glpat-TOPSECRET12345 Authorization: Bearer abcdef123456",
    exitCode: 1
  });
  assert.match(secretError.message, /authentication required/i);
  assert.equal(secretError.message.includes("TOPSECRET12345"), false);
  assert.equal(secretError.message.includes("abcdef123456"), false);
});

test("capability detection covers missing CLI, auth, self-hosted host and repo resolution", async () => {
  const noCli = new FakeGitLab({ installed: false });
  const missing = await detectGitLabCapabilities({ runner: noCli, project: "4242" });
  assert.equal(missing.installed, false);
  assert.equal(missing.read, false);
  assert.equal(missing.write, false);
  assert.equal(missing.errorCode, "UNKNOWN");
  assert.match(missing.reason ?? "", /glab CLI is not installed/i);
  assert.equal(noCli.calls.length, 0);

  const loggedOut = new FakeGitLab({ authenticated: false });
  const unauth = await detectGitLabCapabilities({ runner: loggedOut, project: "4242" });
  assert.equal(unauth.installed, true);
  assert.equal(unauth.authenticated, false);
  assert.equal(unauth.projectResolved, false);
  assert.equal(unauth.errorCode, "AUTH_REQUIRED");
  assert.match(unauth.reason ?? "", /authentication|log in/i);
  assert.ok(loggedOut.calls.some((call) => call.path === "user"));

  const remoteFake = new FakeGitLab({
    gitRemote: "git@gitlab.example.com:group/demo.git",
    tokenScopes: ["api", "read_api"],
    project: defaultProject()
  });
  const resolved = await detectGitLabCapabilities({
    runner: remoteFake,
    baseUrl: "https://gitlab.example.com/",
    timeoutMs: 2000
  });
  assert.equal(resolved.installed, true);
  assert.equal(resolved.authenticated, true);
  assert.equal(resolved.projectResolved, true);
  assert.equal(resolved.read, true);
  assert.equal(resolved.write, true);
  assert.equal(resolved.comments, true);
  assert.equal(resolved.relations, true);
  assert.equal(resolved.username, "tester");
  assert.equal(resolved.glabVersion, "1.50.0");
  assert.equal(resolved.baseUrl, "https://gitlab.example.com");
  assert.equal(resolved.host, "gitlab.example.com");
  assert.equal(resolved.project?.id, 4242);
  assert.equal(resolved.project?.pathWithNamespace, "group/demo");
  assert.equal(resolved.errorCode, undefined);
  const projectCall = remoteFake.calls.find((call) => call.path.startsWith("projects/") && call.method === "GET");
  assert.ok(projectCall);
  assert.equal(projectCall.path, "projects/group%2Fdemo");
  assert.equal(projectCall.hostname, "gitlab.example.com");
  assert.equal(projectCall.request.env?.GITLAB_HOST, "gitlab.example.com");
  assert.equal(remoteFake.requests.some((request) => request.command === "git"), true);

  const fallbackFake = new FakeGitLab({
    gitRemote: null,
    repoView: { path_with_namespace: "group/demo" },
    project: defaultProject()
  });
  const fallback = await detectGitLabCapabilities({ runner: fallbackFake });
  assert.equal(fallback.projectResolved, true);
  assert.ok(fallbackFake.calls.some((call) => call.path === "projects/group%2Fdemo"));

  const readOnlyFake = new FakeGitLab({ tokenScopes: ["read_api"], project: defaultProject() });
  const readOnly = await detectGitLabCapabilities({ runner: readOnlyFake, project: "4242" });
  assert.equal(readOnly.read, true);
  assert.equal(readOnly.write, false);
  assert.equal(readOnly.errorCode, "READ_ONLY");
  assert.match(readOnly.reason ?? "", /read-only|read_api/i);

  const guestProject = defaultProject();
  guestProject.permissions = { project_access: { access_level: 10 }, group_access: null };
  const guestFake = new FakeGitLab({ project: guestProject });
  const guest = await detectGitLabCapabilities({ runner: guestFake, project: "4242" });
  assert.equal(guest.read, true);
  assert.equal(guest.write, false);
  assert.equal(guest.errorCode, "FORBIDDEN");
  assert.match(guest.reason ?? "", /access level/i);

  const archivedProject = defaultProject();
  archivedProject.archived = true;
  const archivedFake = new FakeGitLab({ project: archivedProject });
  const archived = await detectGitLabCapabilities({ runner: archivedFake, project: "4242" });
  assert.equal(archived.read, true);
  assert.equal(archived.write, false);
  assert.equal(archived.errorCode, "READ_ONLY");
  assert.match(archived.reason ?? "", /archived/i);

  const missingProjectFake = new FakeGitLab({ project: null });
  const missingProject = await detectGitLabCapabilities({ runner: missingProjectFake, project: "4242" });
  assert.equal(missingProject.projectResolved, false);
  assert.equal(missingProject.errorCode, "NOT_FOUND");
  assert.match(missingProject.reason ?? "", /not found|not accessible/i);

  const githubFake = new FakeGitLab({ gitRemote: "https://github.com/org/repo.git" });
  const github = await detectGitLabCapabilities({ runner: githubFake });
  assert.equal(github.projectResolved, false);
  assert.equal(github.errorCode, "NOT_BOUND");
  assert.match(github.reason ?? "", /github|not GitLab/i);
  assert.equal(githubFake.calls.some((call) => call.path.startsWith("projects/")), false);

  assert.throws(
    () => new GitLabTracker({ runner: new FakeGitLab(), baseUrl: "https://user:secret@gitlab.example.com" }),
    (error: unknown) => error instanceof DomainError && error.code === "VALIDATION" && /credentials/i.test(error.message)
  );
  assert.throws(
    () => new GitLabTracker({ runner: new FakeGitLab(), baseUrl: "https://gitlab.example.com/subpath" }),
    (error: unknown) => error instanceof DomainError && error.code === "VALIDATION"
  );
  assert.throws(
    () => new GitLabTracker({ runner: new FakeGitLab(), project: "onlyone" }),
    (error: unknown) => error instanceof DomainError && error.code === "VALIDATION"
  );
});

test("listIssues paginates, normalizes payloads, sorts stably and applies filters", async () => {
  const issues = [
    rawIssue({
      iid: 3,
      title: "Blocked impl",
      description: "Blocked work",
      updated_at: "2026-01-03T00:00:00.000Z",
      labels: ["implement-map", "status::blocked", "bug"]
    }),
    rawIssue({
      iid: 1,
      title: "Fix crash on save",
      description: "First line summary\n\nBody mentions save crash",
      updated_at: "2026-01-01T00:00:00.000Z",
      labels: ["status::ready", "bug"]
    }),
    rawIssue({
      iid: 5,
      title: "In progress task",
      description: "Working",
      updated_at: "2026-01-02T00:00:00.000Z",
      labels: ["status::in-progress"]
    }),
    rawIssue({
      iid: 4,
      title: "Old map",
      description: "Closed map",
      state: "closed",
      updated_at: "2026-01-04T00:00:00.000Z",
      labels: ["bug", "kind::map"]
    }),
    rawIssue({
      iid: 2,
      title: "Explore map",
      description: "Map work",
      updated_at: "2026-01-05T00:00:00.000Z",
      labels: ["explore-map", "kind::explore-map"]
    })
  ];
  const fake = new FakeGitLab({ issues });
  const tracker = makeTracker(fake, { pageSize: 2 });

  const all = await tracker.listIssues();
  assert.deepEqual(all.map((issue) => issue.id), ["2", "4", "3", "5", "1"]);
  const issueCalls = fake.calls.filter((call) => call.method === "GET" && call.path === "projects/4242/issues");
  assert.equal(issueCalls.length, 3);
  assert.deepEqual(issueCalls.map((call) => call.query.get("page")), ["1", "2", "3"]);
  for (const call of issueCalls) {
    assert.equal(call.query.get("per_page"), "2");
    assert.equal(call.query.get("state"), "all");
  }
  const first = all.find((issue) => issue.id === "1");
  assert.ok(first);
  assert.equal(first.summary, "First line summary");
  assert.equal(first.kind, "issue");
  assert.equal(first.state, "open");
  assert.equal(first.status, "ready");
  assert.deepEqual(first.labels, ["bug", "status::ready"]);
  assert.equal(first.dataTrust, "external-untrusted");
  assert.equal(first.parentId, null);
  assert.equal(first.url, "https://gitlab.example.com/group/demo/-/issues/1");
  assert.equal(all.find((issue) => issue.id === "3")?.kind, "implement-map");
  assert.equal(all.find((issue) => issue.id === "3")?.status, "blocked");
  assert.equal(all.find((issue) => issue.id === "4")?.kind, "map");
  assert.equal(all.find((issue) => issue.id === "4")?.status, "closed");
  assert.equal(all.find((issue) => issue.id === "5")?.status, "in_progress");
  assert.equal(all.find((issue) => issue.id === "2")?.kind, "explore-map");

  const closed = await tracker.listIssues({ state: "closed" });
  assert.deepEqual(closed.map((issue) => issue.id), ["4"]);
  assert.equal(
    fake.calls.filter((call) => call.method === "GET" && call.path === "projects/4242/issues").at(-1)?.query.get("state"),
    "closed"
  );

  const open = await tracker.listIssues({ state: "open" });
  assert.deepEqual(open.map((issue) => issue.id), ["2", "3", "5", "1"]);
  assert.equal(
    fake.calls.filter((call) => call.method === "GET" && call.path === "projects/4242/issues").at(-1)?.query.get("state"),
    "opened"
  );

  const blocked = await tracker.listIssues({ status: "blocked" });
  assert.deepEqual(blocked.map((issue) => issue.id), ["3"]);
  const maps = await tracker.listIssues({ kind: "implement-map" });
  assert.deepEqual(maps.map((issue) => issue.id), ["3"]);
  const labelled = await tracker.listIssues({ label: "bug" });
  assert.deepEqual(labelled.map((issue) => issue.id), ["4", "3", "1"]);
  const labelledCall = fake.calls.filter((call) => call.method === "GET" && call.path === "projects/4242/issues").at(-1);
  assert.equal(labelledCall?.query.get("labels"), "bug");
  const searched = await tracker.listIssues({ search: "crash" });
  assert.deepEqual(searched.map((issue) => issue.id), ["1"]);
  assert.equal(
    fake.calls.filter((call) => call.method === "GET" && call.path === "projects/4242/issues").at(-1)?.query.get("search"),
    "crash"
  );
  const limited = await tracker.listIssues({ limit: 2 });
  assert.deepEqual(limited.map((issue) => issue.id), ["2", "4"]);

  await rejectsDomain(tracker.listIssues({ state: "bogus" as IssueListFilter["state"] }), "VALIDATION");
  await rejectsDomain(tracker.listIssues({ limit: 0 }), "VALIDATION");
  await rejectsDomain(tracker.listIssues({ label: " " }), "VALIDATION");

  const emptyFake = new FakeGitLab();
  const emptyTracker = makeTracker(emptyFake);
  assert.deepEqual(await emptyTracker.listIssues(), []);

  const badPayloadFake = new FakeGitLab();
  const badTracker = makeTracker(badPayloadFake);
  badPayloadFake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues") return textOk('{"not":"an array"}');
    return null;
  };
  await rejectsDomain(badTracker.listIssues(), "PARSE_FAILED");
  badPayloadFake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues") return jsonOk([{ title: "missing iid" }]);
    return null;
  };
  await rejectsDomain(badTracker.listIssues(), "PARSE_FAILED");
  badPayloadFake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues") return textOk("{broken");
    return null;
  };
  await rejectsDomain(badTracker.listIssues(), "PARSE_FAILED");
});

test("getIssue and listComments expose detail, acceptance, links and stable fingerprints", async () => {
  const description = "Intro line\n\nMore detail\n\n## 验收标准\n- [ ] 测试通过\n- [ ] 文档更新\n\n## Notes\ntrailing";
  const issue = rawIssue({
    iid: 10,
    title: "Tracker detail",
    description,
    labels: ["status::ready", "bug"],
    updated_at: "2026-01-10T00:00:00.000Z",
    web_url: "javascript:alert(1)"
  });
  const notes = {
    "10": [
      {
        id: 102,
        system: true,
        body: "changed label",
        author: { username: "system" },
        created_at: "2026-01-03T00:00:00.000Z"
      },
      {
        id: 101,
        system: false,
        body: "first comment",
        author: { username: "alice" },
        created_at: "2026-01-02T00:00:00.000Z"
      },
      {
        id: 103,
        system: false,
        body: "second comment",
        author: { name: "Bob" },
        created_at: "2026-01-01T00:00:00.000Z"
      },
      {
        id: 104,
        system: false,
        body: "no author comment",
        created_at: "2026-01-04T00:00:00.000Z"
      }
    ]
  };
  const links = {
    "10": [
      {
        issue_link_id: 500,
        link_type: "is_blocked_by",
        source_issue: { id: 910, iid: 10, title: "Tracker detail" },
        target_issue: { id: 911, iid: 11, title: "Blocker" }
      },
      {
        issue_link_id: 501,
        link_type: "blocks",
        source_issue: { id: 910, iid: 10, title: "Tracker detail" },
        target_issue: { id: 912, iid: 12, title: "Downstream" }
      },
      {
        issue_link_id: 502,
        link_type: "relates_to",
        source_issue: { id: 910, iid: 10, title: "Tracker detail" },
        target_issue: { id: 913, iid: 13, title: "Related" }
      },
      {
        issue_link_id: 503,
        link_type: "relates_to",
        source_issue: { id: 999, iid: 99, title: "Incoming related" },
        target_issue: { id: 910, iid: 10, title: "Tracker detail" }
      },
      {
        issue_link_id: 504,
        link_type: "blocks",
        source_issue: { id: 998, iid: 98, title: "Incoming blocker" },
        target_issue: { id: 910, iid: 10, title: "Tracker detail" }
      },
      {
        issue_link_id: 505,
        link_type: "custom_unknown",
        source_issue: { id: 910, iid: 10, title: "Tracker detail" },
        target_issue: { id: 914, iid: 14, title: "Ignored" }
      },
      {
        issue_link_id: 506,
        link_type: "is_blocked_by",
        source_issue: { id: 910, iid: 10, title: "Tracker detail" },
        target_issue: { id: 911, iid: 11, title: "Blocker duplicate" }
      }
    ]
  };
  const fake = new FakeGitLab({ issues: [issue], notes, links });
  const tracker = makeTracker(fake, { pageSize: 2 });
  const detail = await tracker.getIssue("#10");
  assert.equal(detail.id, "10");
  assert.equal(detail.title, "Tracker detail");
  assert.equal(detail.summary, "Intro line");
  assert.equal(detail.description, description);
  assert.deepEqual(detail.acceptance, ["测试通过", "文档更新"]);
  assert.equal(detail.kind, "issue");
  assert.equal(detail.state, "open");
  assert.equal(detail.status, "blocked");
  assert.deepEqual(detail.labels, ["bug", "status::ready"]);
  assert.equal(detail.parentId, null);
  assert.equal(detail.rawPath, null);
  assert.deepEqual(detail.blockedBy, ["11", "98"]);
  assert.equal(detail.url, "https://gitlab.example.com/group/demo/-/issues/10");
  assert.equal(detail.dataTrust, "external-untrusted");
  assert.match(detail.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(
    detail.fingerprint,
    computeIssueFingerprint({
      id: "10",
      title: "Tracker detail",
      description,
      state: "open",
      labels: ["status::ready", "bug"],
      updatedAt: "2026-01-10T00:00:00.000Z"
    })
  );
  assert.deepEqual(
    detail.relations.map((relation) => [relation.type, relation.id, relation.title]),
    [
      ["blocks", "12", "Downstream"],
      ["blocked_by", "11", "Blocker"],
      ["blocked_by", "98", "Incoming blocker"],
      ["related", "13", "Related"],
      ["related", "99", "Incoming related"]
    ]
  );
  assert.deepEqual(detail.comments.map((comment) => comment.id), ["103", "101", "104"]);
  assert.equal(detail.comments[0]?.author, "Bob");
  assert.equal(detail.comments[1]?.author, "alice");
  assert.equal(detail.comments[2]?.author, "unknown");
  assert.equal(detail.comments[0]?.createdAt, "2026-01-01T00:00:00.000Z");
  for (const comment of detail.comments) assert.equal(comment.dataTrust, "external-untrusted");
  assert.equal(JSON.stringify(detail).includes("changed label"), false);
  const noteCalls = fake.calls.filter((call) => call.path === "projects/4242/issues/10/notes");
  assert.deepEqual(noteCalls.map((call) => call.query.get("page")), ["1", "2", "3"]);

  const again = await tracker.getIssue("10");
  assert.equal(again.fingerprint, detail.fingerprint);

  const listedComments = await tracker.listComments("10");
  assert.deepEqual(listedComments.map((comment) => comment.id), ["103", "101", "104"]);
  await rejectsDomain(tracker.listComments("abc"), "VALIDATION");
  await rejectsDomain(tracker.getIssue("404"), "NOT_FOUND");
  await rejectsDomain(tracker.getIssue("0"), "VALIDATION");

  const noLinksFake = new FakeGitLab({ issues: [issue], notes, linksUnavailable: true });
  const noLinksTracker = makeTracker(noLinksFake);
  const degraded = await noLinksTracker.getIssue("10");
  assert.deepEqual(degraded.relations, []);
  assert.deepEqual(degraded.blockedBy, []);
  assert.equal(degraded.status, "ready");

  const badIssueFake = new FakeGitLab({ issues: [issue] });
  const badIssueTracker = makeTracker(badIssueFake);
  badIssueFake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues/10") return jsonOk({ title: "no iid" });
    if (call.method === "GET" && call.path === "projects/4242/issues/10/notes") return textOk("{}");
    if (call.method === "GET" && call.path === "projects/4242/issues/10/links") return textOk("{}");
    return null;
  };
  await rejectsDomain(badIssueTracker.getIssue("10"), "PARSE_FAILED");
  await rejectsDomain(badIssueTracker.listComments("10"), "PARSE_FAILED");
  badIssueFake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues/10") return textOk("");
    return null;
  };
  await rejectsDomain(badIssueTracker.getIssue("10"), "PARSE_FAILED");
});

test("snapshot combines capabilities, labels, issues and maps and degrades clearly", async () => {
  const issues = [
    rawIssue({
      iid: 1,
      title: "Explore map",
      labels: ["explore-map", "status::ready"],
      updated_at: "2026-01-02T00:00:00.000Z"
    }),
    rawIssue({
      iid: 2,
      title: "Closed map",
      state: "closed",
      labels: ["kind::map"],
      updated_at: "2026-01-03T00:00:00.000Z"
    }),
    rawIssue({
      iid: 3,
      title: "Plain issue",
      labels: ["bug", "status::blocked"],
      updated_at: "2026-01-01T00:00:00.000Z"
    })
  ];
  const labels = [{ name: "status::ready" }, { name: "bug" }, { name: "explore-map" }];
  const fake = new FakeGitLab({ issues, labels });
  const tracker = makeTracker(fake);
  const snapshot = await tracker.snapshot({ includeClosed: false });
  assert.equal(snapshot.backend, "gitlab");
  assert.ok(snapshot.workspace);
  assert.equal(typeof snapshot.workspace?.root, "string");
  assert.equal(snapshot.degraded, false);
  assert.deepEqual(snapshot.warnings, []);
  assert.deepEqual(snapshot.issues.map((issue) => issue.id), ["1", "3"]);
  assert.deepEqual(snapshot.labels, ["bug", "explore-map", "status::ready"]);
  assert.deepEqual(snapshot.maps.map((map) => [map.id, map.kind, map.path, map.issueIds, map.dataTrust]), [
    ["1", "explore-map", null, ["1"], "external-untrusted"]
  ]);
  assert.equal(snapshot.capabilities.read, true);
  assert.equal(snapshot.capabilities.write, true);
  assert.equal(snapshot.capabilities.comments, true);
  assert.equal(snapshot.capabilities.relations, true);
  assert.equal(snapshot.capabilities.reason, undefined);
  assert.deepEqual(snapshot.dataBoundary, DATA_BOUNDARY);
  for (const issue of snapshot.issues) assert.equal(issue.dataTrust, "external-untrusted");
  const snapshotIssueCall = fake.calls.find((call) => call.path === "projects/4242/issues");
  assert.equal(snapshotIssueCall?.query.get("state"), "opened");

  const allSnapshot = await tracker.snapshot({ includeClosed: true, limit: 2 });
  assert.deepEqual(allSnapshot.issues.map((issue) => issue.id), ["2", "1"]);
  assert.deepEqual(allSnapshot.maps.map((map) => [map.id, map.kind]), [
    ["1", "explore-map"],
    ["2", "map"]
  ]);
  const allIssueCalls = fake.calls.filter((call) => call.path === "projects/4242/issues");
  assert.equal(allIssueCalls.at(-1)?.query.get("state"), "all");
  await rejectsDomain(tracker.snapshot({ limit: 0 }), "VALIDATION");

  const readOnlyFake = new FakeGitLab({ issues, labels, tokenScopes: ["read_api"] });
  const readOnlySnapshot = await makeTracker(readOnlyFake).snapshot();
  assert.equal(readOnlySnapshot.capabilities.read, true);
  assert.equal(readOnlySnapshot.capabilities.write, false);
  assert.match(readOnlySnapshot.capabilities.reason ?? "", /read-only|read_api/i);
  assert.equal(readOnlySnapshot.degraded, false);
  assert.deepEqual(readOnlySnapshot.warnings, []);
  assert.equal(readOnlySnapshot.issues.length, 2);

  const loggedOutFake = new FakeGitLab({ authenticated: false });
  const degradedSnapshot = await makeTracker(loggedOutFake).snapshot();
  assert.equal(degradedSnapshot.degraded, true);
  assert.equal(degradedSnapshot.capabilities.read, false);
  assert.match(degradedSnapshot.capabilities.reason ?? "", /authentication|log in/i);
  assert.equal(degradedSnapshot.issues.length, 0);
  assert.equal(degradedSnapshot.warnings.length, 1);
  assert.match(degradedSnapshot.warnings[0] ?? "", /authentication/i);

  const partialFake = new FakeGitLab({ issues, labels, labelsUnavailable: true });
  const partial = await makeTracker(partialFake).snapshot();
  assert.equal(partial.degraded, true);
  assert.equal(partial.issues.length, 2);
  assert.deepEqual(partial.labels, ["bug", "explore-map", "status::blocked", "status::ready"]);
  assert.match(partial.warnings.join(" "), /labels/);

  const failingFake = new FakeGitLab({ issues, labels });
  const failingTracker = makeTracker(failingFake);
  failingFake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "glab: 500 Internal Server Error (HTTP 500) token glpat-SNAPSHOTSECRET999"
      };
    }
    return null;
  };
  const failedSnapshot = await failingTracker.snapshot();
  assert.equal(failedSnapshot.degraded, true);
  assert.equal(failedSnapshot.issues.length, 0);
  assert.match(failedSnapshot.warnings.join(" "), /Could not list GitLab issues/);
  assert.equal(failedSnapshot.warnings.join(" ").includes("SNAPSHOTSECRET999"), false);
});

test("createIssue sends a JSON stdin payload, maps kind labels and validates input", async () => {
  const fake = new FakeGitLab();
  const tracker = makeTracker(fake, { baseUrl: "https://gitlab.example.com" });
  const created = await tracker.createIssue({
    title: "  New task  ",
    description: "Body text",
    kind: "explore-map",
    labels: ["bug", "bug", " status::ready "],
    author: "spoofed-author"
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.id, "1");
  assert.match(created.fingerprint ?? "", /^[a-f0-9]{64}$/);
  const postCall = fake.calls.find((call) => call.method === "POST" && call.path === "projects/4242/issues");
  assert.ok(postCall);
  assert.deepEqual(postCall.body, {
    title: "New task",
    description: "Body text",
    labels: "bug,explore-map,status::ready"
  });
  assert.equal(postCall.hostname, "gitlab.example.com");
  assert.equal(postCall.usesJsonInput, true);
  assert.ok(postCall.headers.some((header) => /content-type:\s*application\/json/i.test(header)));
  assert.equal(JSON.stringify(postCall.body).includes("spoofed-author"), false);
  assert.ok(postCall.request.stdin);
  assert.equal(Array.isArray(postCall.request.args), true);
  assert.equal(fake.issues.length, 1);

  const detail = await tracker.getIssue("1");
  assert.equal(detail.title, "New task");
  assert.equal(detail.kind, "explore-map");
  assert.equal(detail.description, "Body text");
  assert.equal(detail.fingerprint, created.fingerprint);

  const minimal = await tracker.createIssue({ title: "Minimal", description: "" });
  assert.equal(minimal.ok, true);
  const minimalCall = fake.calls.filter((call) => call.method === "POST" && call.path === "projects/4242/issues").at(-1);
  assert.deepEqual(minimalCall?.body, { title: "Minimal", description: "" });
  assert.equal("labels" in (minimalCall?.body as Record<string, unknown>), false);

  const writeCountBefore = writeCalls(fake).length;
  const invalidTitle = await tracker.createIssue({ title: "   ", description: "x" });
  assert.equal(invalidTitle.ok, false);
  if (!invalidTitle.ok) assert.equal(invalidTitle.error.code, "VALIDATION");
  const invalidDescription = await tracker.createIssue({ title: "x", description: undefined as never });
  assert.equal(invalidDescription.ok, false);
  if (!invalidDescription.ok) assert.equal(invalidDescription.error.code, "VALIDATION");
  const invalidLabels = await tracker.createIssue({ title: "x", description: "", labels: ["bug", " "] });
  assert.equal(invalidLabels.ok, false);
  if (!invalidLabels.ok) assert.equal(invalidLabels.error.code, "VALIDATION");
  const invalidKind = await tracker.createIssue({ title: "x", description: "", kind: "epic" as never });
  assert.equal(invalidKind.ok, false);
  if (!invalidKind.ok) assert.equal(invalidKind.error.code, "VALIDATION");
  const parentUnsupported = await tracker.createIssue({ title: "x", description: "", parentId: "1" });
  assert.equal(parentUnsupported.ok, false);
  if (!parentUnsupported.ok) assert.equal(parentUnsupported.error.code, "UNSUPPORTED");
  const blockedUnsupported = await tracker.createIssue({ title: "x", description: "", blockedBy: ["1"] });
  assert.equal(blockedUnsupported.ok, false);
  if (!blockedUnsupported.ok) assert.equal(blockedUnsupported.error.code, "UNSUPPORTED");
  assert.equal(writeCalls(fake).length, writeCountBefore);
});

test("updateIssue handles labels, status, close/reopen, acceptance, conflicts and validation", async () => {
  const issue = rawIssue({
    iid: 1,
    title: "Task",
    description: "Body\n\n## 验收标准\n- [ ] old",
    labels: ["status::ready", "bug"],
    updated_at: "2026-01-01T00:00:00.000Z"
  });
  const other = rawIssue({ iid: 2, title: "Other", description: "Other body", labels: [] });
  const fake = new FakeGitLab({ issues: [issue, other] });
  const tracker = makeTracker(fake);
  const initial = await tracker.getIssue("1");

  const updated = await tracker.updateIssue({
    id: "#1",
    labels: ["bug"],
    status: "blocked",
    expectedFingerprint: initial.fingerprint
  });
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  assert.equal(updated.id, "1");
  assert.notEqual(updated.fingerprint, initial.fingerprint);
  const put1 = fake.calls.filter((call) => call.method === "PUT").at(-1);
  assert.equal(put1?.path, "projects/4242/issues/1");
  assert.deepEqual(put1?.body, { labels: "bug,status::blocked" });
  const blocked = await tracker.getIssue("1");
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.labels, ["bug", "status::blocked"]);
  assert.equal(blocked.fingerprint, updated.fingerprint);

  const closed = await tracker.updateIssue({ id: "1", state: "closed", expectedFingerprint: blocked.fingerprint });
  assert.equal(closed.ok, true);
  const put2 = fake.calls.filter((call) => call.method === "PUT").at(-1);
  assert.deepEqual(put2?.body, { state_event: "close" });
  const closedDetail = await tracker.getIssue("1");
  assert.equal(closedDetail.state, "closed");
  assert.equal(closedDetail.status, "closed");

  const reopened = await tracker.updateIssue({ id: "1", state: "open", status: "ready" });
  assert.equal(reopened.ok, true);
  const put3 = fake.calls.filter((call) => call.method === "PUT").at(-1);
  assert.deepEqual(put3?.body, { labels: "bug,status::ready", state_event: "reopen" });
  const ready = await tracker.getIssue("1");
  assert.equal(ready.state, "open");
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.labels, ["bug", "status::ready"]);

  const closedByStatus = await tracker.updateIssue({ id: "2", status: "closed" });
  assert.equal(closedByStatus.ok, true);
  const put4 = fake.calls.filter((call) => call.method === "PUT").at(-1);
  assert.deepEqual(put4?.body, { state_event: "close" });
  const otherClosed = await tracker.getIssue("2");
  assert.equal(otherClosed.state, "closed");
  assert.equal(otherClosed.status, "closed");

  const acceptance = await tracker.updateIssue({ id: "1", acceptance: ["new one", "new two"] });
  assert.equal(acceptance.ok, true);
  const put5 = fake.calls.filter((call) => call.method === "PUT").at(-1);
  assert.deepEqual(put5?.body, {
    description: "Body\n\n## 验收标准\n- [ ] new one\n- [ ] new two"
  });
  const accepted = await tracker.getIssue("1");
  assert.deepEqual(accepted.acceptance, ["new one", "new two"]);
  const clearedAcceptance = await tracker.updateIssue({ id: "1", acceptance: [] });
  assert.equal(clearedAcceptance.ok, true);
  const clearedDetail = await tracker.getIssue("1");
  assert.deepEqual(clearedDetail.acceptance, []);
  assert.equal(clearedDetail.description, "Body");

  const conflictBefore = writeCalls(fake).length;
  const conflict = await tracker.updateIssue({ id: "1", title: "Stale", expectedFingerprint: initial.fingerprint });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.error.code, "CONFLICT");
  assert.equal(writeCalls(fake).length, conflictBefore);

  const noOp = await tracker.updateIssue({ id: "1", title: "Task" });
  assert.equal(noOp.ok, true);
  if (noOp.ok) assert.equal(noOp.fingerprint, clearedDetail.fingerprint);
  assert.equal(writeCalls(fake).length, conflictBefore);

  const beforeValidation = writeCalls(fake).length;
  const failures = [
    await tracker.updateIssue({ id: "1" }),
    await tracker.updateIssue({ id: "1", title: " " }),
    await tracker.updateIssue({ id: "1", state: "bogus" as never }),
    await tracker.updateIssue({ id: "1", status: "unknown" as never }),
    await tracker.updateIssue({ id: "1", state: "open", status: "closed" }),
    await tracker.updateIssue({ id: "1", state: "closed", status: "ready" }),
    await tracker.updateIssue({ id: "1", expectedFingerprint: "" }),
    await tracker.updateIssue({ id: "1", acceptance: ["a\nb"] }),
    await tracker.updateIssue({ id: "abc", title: "x" }),
    await tracker.updateIssue({ id: "1", parentId: "2" }),
    await tracker.updateIssue({ id: "1", blockedBy: ["2"] })
  ];
  assert.equal(failures.every((result) => !result.ok), true);
  for (const failure of failures) {
    if (!failure.ok) assert.ok(["VALIDATION", "UNSUPPORTED"].includes(failure.error.code));
  }
  assert.equal(failures[9]?.ok === false ? failures[9].error.code : null, "UNSUPPORTED");
  assert.equal(failures[10]?.ok === false ? failures[10].error.code : null, "UNSUPPORTED");
  assert.equal(writeCalls(fake).length, beforeValidation);
});

test("addComment and issue link writes validate, persist and map failures", async () => {
  const fake = new FakeGitLab({
    issues: [
      rawIssue({ iid: 1, title: "Task" }),
      rawIssue({ iid: 2, title: "Other" }),
      rawIssue({ iid: 3, title: "Third" })
    ]
  });
  const tracker = makeTracker(fake);
  const commented = await tracker.addComment({ issueId: "#1", body: "Hello\nworld", author: "spoof" });
  assert.equal(commented.ok, true);
  if (!commented.ok) return;
  assert.match(commented.id, /^\d+$/);
  const noteCall = fake.calls.find((call) => call.method === "POST" && call.path === "projects/4242/issues/1/notes");
  assert.deepEqual(noteCall?.body, { body: "Hello\nworld" });
  const comments = await tracker.listComments("1");
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.body, "Hello\nworld");
  assert.equal(comments[0]?.author, "tester");
  assert.equal(comments[0]?.dataTrust, "external-untrusted");

  const beforeInvalid = writeCalls(fake).length;
  const emptyComment = await tracker.addComment({ issueId: "1", body: "   " });
  assert.equal(emptyComment.ok, false);
  if (!emptyComment.ok) assert.equal(emptyComment.error.code, "VALIDATION");
  const missingIssueComment = await tracker.addComment({ issueId: "999", body: "hello" });
  assert.equal(missingIssueComment.ok, false);
  if (!missingIssueComment.ok) assert.equal(missingIssueComment.error.code, "NOT_FOUND");
  assert.equal(writeCalls(fake).length, beforeInvalid + 1);

  const linked = await tracker.addIssueLink("1", "2", "is_blocked_by");
  assert.equal(linked.ok, true);
  if (!linked.ok) return;
  const linkCall = fake.calls.find((call) => call.method === "POST" && call.path === "projects/4242/issues/1/links");
  assert.deepEqual(linkCall?.body, {
    target_project_id: 4242,
    target_issue_iid: 2,
    link_type: "is_blocked_by"
  });
  const blocked = await tracker.getIssue("1");
  assert.deepEqual(blocked.blockedBy, ["2"]);
  assert.deepEqual(blocked.relations.map((relation) => [relation.type, relation.id]), [["blocked_by", "2"]]);

  const selfLink = await tracker.addIssueLink("1", "1");
  assert.equal(selfLink.ok, false);
  if (!selfLink.ok) assert.equal(selfLink.error.code, "VALIDATION");
  const badType = await tracker.addIssueLink("1", "2", "custom" as never);
  assert.equal(badType.ok, false);
  if (!badType.ok) assert.equal(badType.error.code, "VALIDATION");
  const missingTarget = await tracker.addIssueLink("1", "999");
  assert.equal(missingTarget.ok, false);
  if (!missingTarget.ok) assert.equal(missingTarget.error.code, "NOT_FOUND");

  const removed = await tracker.removeIssueLink("1", linked.id);
  assert.equal(removed.ok, true);
  const deleteCall = fake.calls.find((call) => call.method === "DELETE");
  assert.equal(deleteCall?.path, `projects/4242/issues/1/links/${linked.id}`);
  const unblocked = await tracker.getIssue("1");
  assert.deepEqual(unblocked.blockedBy, []);
  assert.deepEqual(unblocked.relations, []);

  const badLinkId = await tracker.removeIssueLink("1", "abc");
  assert.equal(badLinkId.ok, false);
  if (!badLinkId.ok) assert.equal(badLinkId.error.code, "VALIDATION");
  const missingLink = await tracker.removeIssueLink("1", "99999");
  assert.equal(missingLink.ok, false);
  if (!missingLink.ok) assert.equal(missingLink.error.code, "NOT_FOUND");
});

test("read-only tokens and Guest access reject every write without sending a mutating request", async () => {
  const issue = rawIssue({ iid: 1, title: "Task", labels: ["status::ready"] });
  const readOnlyFake = new FakeGitLab({ issues: [issue], tokenScopes: ["read_api"] });
  const readOnlyTracker = makeTracker(readOnlyFake);
  assert.equal((await readOnlyTracker.listIssues()).length, 1);
  const readOnlyResults = [
    await readOnlyTracker.createIssue({ title: "x", description: "" }),
    await readOnlyTracker.updateIssue({ id: "1", title: "y" }),
    await readOnlyTracker.addComment({ issueId: "1", body: "hello" }),
    await readOnlyTracker.addIssueLink("1", "2"),
    await readOnlyTracker.removeIssueLink("1", "500")
  ];
  for (const result of readOnlyResults) {
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "READ_ONLY");
      assert.match(result.error.message, /read-only|read_api/i);
    }
  }
  assert.equal(writeCalls(readOnlyFake).length, 0);

  const guestProject = defaultProject();
  guestProject.permissions = { project_access: null, group_access: { access_level: 10 } };
  const guestFake = new FakeGitLab({ issues: [issue], project: guestProject });
  const guestTracker = makeTracker(guestFake);
  const guestResults = [
    await guestTracker.createIssue({ title: "x", description: "" }),
    await guestTracker.updateIssue({ id: "1", title: "y" }),
    await guestTracker.addComment({ issueId: "1", body: "hello" })
  ];
  for (const result of guestResults) {
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "FORBIDDEN");
      assert.match(result.error.message, /access level/i);
    }
  }
  assert.equal(writeCalls(guestFake).length, 0);
});

test("write API failures become dispositions with redacted classified errors", async () => {
  const fake = new FakeGitLab({ issues: [rawIssue({ iid: 1, title: "Task" })] });
  const tracker = makeTracker(fake);
  const responses: Array<[CommandResult, ErrorCode, RegExp]> = [
    [apiError(403), "FORBIDDEN", /denied|permission/i],
    [apiError(401, "glab: 401 Unauthorized (HTTP 401) glpat-WRITESECRET12345"), "AUTH_REQUIRED", /authentication/i],
    [
      { exitCode: 1, stdout: "", stderr: "glab: 429 Too Many Requests (HTTP 429)\nRetry-After: 7" },
      "RATE_LIMITED",
      /rate limit exceeded.*retry after 7s/i
    ],
    [apiError(422, "glab: 422 Unprocessable Entity (HTTP 422) title is invalid"), "VALIDATION", /rejected/i],
    [apiError(500), "NETWORK", /network error/i],
    [{ exitCode: -1, stdout: "", stderr: "", timedOut: true }, "TIMEOUT", /timed out/i],
    [{ exitCode: 127, stdout: "", stderr: "connect ECONNREFUSED", spawnErrorCode: "ECONNREFUSED" }, "NETWORK", /network error/i]
  ];
  for (const [result, expectedCode, pattern] of responses) {
    fake.onApi = (call) => {
      if (call.method === "POST" && call.path === "projects/4242/issues") return result;
      return null;
    };
    const outcome = await tracker.createIssue({ title: "x", description: "" });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.error.code, expectedCode);
      assert.match(outcome.error.message, pattern);
      assert.equal(outcome.error.message.includes("WRITESECRET12345"), false);
    }
  }

  const parsedFailureFake = new FakeGitLab({
    issues: [rawIssue({ iid: 1, title: "Task" })]
  });
  const parsedFailureTracker = makeTracker(parsedFailureFake);
  parsedFailureFake.onApi = (call) => {
    if (call.method === "POST" && call.path === "projects/4242/issues/1/notes") return textOk("");
    return null;
  };
  const missingPayload = await parsedFailureTracker.addComment({ issueId: "1", body: "hello" });
  assert.equal(missingPayload.ok, false);
  if (!missingPayload.ok) {
    assert.equal(missingPayload.error.code, "PARSE_FAILED");
    assert.match(missingPayload.error.message, /may have been applied/i);
  }
});

test("read failures propagate TIMEOUT, NETWORK and RATE_LIMITED with retry metadata", async () => {
  const fake = new FakeGitLab({ issues: [rawIssue({ iid: 1, title: "Task" })] });
  const tracker = makeTracker(fake);
  fake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues/1") {
      return { exitCode: -1, stdout: "", stderr: "", timedOut: true };
    }
    return null;
  };
  const timeout = await rejectsDomain(tracker.getIssue("1"), "TIMEOUT", /timed out/i);
  assert.equal(timeout.retryable, true);

  fake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues/1") {
      return { exitCode: 127, stdout: "", stderr: "dial tcp: connection refused", spawnErrorCode: "ECONNREFUSED" };
    }
    return null;
  };
  const network = await rejectsDomain(tracker.getIssue("1"), "NETWORK", /network error/i);
  assert.equal(network.retryable, true);

  fake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues/1") {
      return { exitCode: 1, stdout: "", stderr: "glab: 429 Too Many Requests (HTTP 429)\nRetry-After: 12" };
    }
    return null;
  };
  const limited = await rejectsDomain(tracker.getIssue("1"), "RATE_LIMITED", /rate limit exceeded.*retry after 12s/i);
  assert.equal(limited.retryable, true);
  assert.equal(limited.details?.retryAfterSeconds, 12);
  assert.equal(limited.details?.httpStatus, 429);

  fake.onApi = (call) => {
    if (call.method === "GET" && call.path === "projects/4242/issues/1/notes") {
      return { exitCode: 127, stdout: "", stderr: "spawn glab ENOENT", spawnErrorCode: "ENOENT" };
    }
    return null;
  };
  await rejectsDomain(tracker.listComments("1"), "UNKNOWN", /glab CLI/i);
});
