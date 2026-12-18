import assert from "node:assert/strict";
import test from "node:test";
import { DATA_BOUNDARY, DomainError } from "../src/contracts/index.js";
import {
  createGitHubTracker,
  detectGitHubEnvironment,
  parseGitHubRemoteUrl,
  parseGitHubRemotes,
  redactGitHubText,
  type CommandOptions,
  type CommandResult,
  type CommandRunner
} from "../src/tracker/github/index.js";

interface RecordedCall {
  command: string;
  args: string[];
  options: CommandOptions | undefined;
}

type Handler = (call: RecordedCall) => CommandResult | Promise<CommandResult> | undefined;

function fakeRunner(handler: Handler): { runner: CommandRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: CommandRunner = async (command, args, options) => {
    const call: RecordedCall = { command, args: [...args], options };
    calls.push(call);
    const result = await handler(call);
    if (result === undefined) {
      return { exitCode: 1, stdout: "", stderr: "unexpected command in fake runner" };
    }
    return result;
  };
  return { runner, calls };
}

function ok(stdout: unknown): CommandResult {
  return {
    exitCode: 0,
    stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
    stderr: ""
  };
}

function fail(stderr: string, extra: Partial<CommandResult> = {}): CommandResult {
  return { exitCode: 1, stdout: "", stderr, ...extra };
}

function repoJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    full_name: "acme/repo",
    html_url: "https://github.com/acme/repo",
    archived: false,
    has_issues: true,
    default_branch: "main",
    permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
    ...overrides
  };
}

function rawIssue(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: number * 1_000,
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    state: "open",
    labels: [],
    html_url: `https://github.com/acme/repo/issues/${number}`,
    created_at: "2025-01-01T00:00:00Z",
    updated_at: "2025-01-01T00:00:00Z",
    user: { login: "octocat" },
    ...overrides
  };
}

function apiInfo(call: RecordedCall): { method: string; endpoint: string } | null {
  if (call.command !== "gh" || call.args[0] !== "api") return null;
  const method = call.args[2];
  const endpoint = call.args[3];
  if (method === undefined || endpoint === undefined) return null;
  return { method, endpoint };
}

function standardDetection(
  repo: Record<string, unknown> = repoJson(),
  remotes = "origin\thttps://github.com/acme/repo.git (fetch)\norigin\thttps://github.com/acme/repo.git (push)\n"
): Handler {
  return (call) => {
    if (call.command === "gh" && call.args[0] === "--version") {
      return ok("gh version 2.62.0 (2025-01-01)\nhttps://github.com/cli/cli/releases/tag/v2.62.0");
    }
    if (call.command === "gh" && call.args[0] === "auth" && call.args[1] === "status") {
      return ok("github.com\n  ✓ Logged in to github.com account tester (keyring)\n");
    }
    if (call.command === "git" && call.args[0] === "remote" && call.args[1] === "-v") {
      return ok(remotes);
    }
    const api = apiInfo(call);
    if (api !== null && api.method === "GET" && api.endpoint === "repos/acme/repo") {
      return ok(repo);
    }
    return undefined;
  };
}

function queryOf(endpoint: string): URLSearchParams {
  return new URL(endpoint, "https://api.github.test/").searchParams;
}

function readJsonStdin(call: RecordedCall): Record<string, unknown> {
  assert.ok(call.options?.stdin, "write command must pass JSON on stdin");
  const parsed: unknown = JSON.parse(call.options.stdin);
  assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

function isDomainErrorWithCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, code);
    return true;
  };
}

test("remote parsing finds a second GitHub remote and ignores non-GitHub origins", () => {
  const output = [
    "origin\thttps://gitlab.com/acme/repo.git (fetch)",
    "origin\thttps://gitlab.com/acme/repo.git (push)",
    "upstream\tgit@github.com:acme/deck.git (fetch)",
    "upstream\tgit@github.com:acme/deck.git (push)"
  ].join("\r\n");
  const remotes = parseGitHubRemotes(output);
  assert.equal(remotes.length, 1);
  assert.deepEqual(remotes[0], {
    remote: "upstream",
    host: "github.com",
    owner: "acme",
    name: "deck",
    slug: "acme/deck"
  });
  assert.equal(parseGitHubRemoteUrl("https://github.com/acme/deck.git")?.slug, "acme/deck");
  assert.equal(parseGitHubRemoteUrl("ssh://git@github.com/acme/deck.git")?.slug, "acme/deck");
  assert.equal(parseGitHubRemoteUrl("git@gitlab.com:acme/deck.git"), null);
});

test("detection reports missing gh and snapshot degrades without throwing", async () => {
  const { runner } = fakeRunner((call) =>
    call.command === "gh" ? { exitCode: 127, stdout: "", stderr: "", errorCode: "ENOENT" } : undefined
  );
  const detection = await detectGitHubEnvironment({ runner });
  assert.equal(detection.ghInstalled, false);
  assert.equal(detection.auth.authenticated, false);
  assert.equal(detection.error?.code, "NOT_BOUND");
  assert.equal(detection.capabilities.read, false);
  assert.equal(detection.capabilities.write, false);

  const tracker = createGitHubTracker({ runner });
  const snapshot = await tracker.snapshot();
  assert.equal(snapshot.backend, "github");
  assert.equal(snapshot.degraded, true);
  assert.deepEqual(snapshot.issues, []);
  assert.equal(snapshot.capabilities.read, false);
  assert.ok(snapshot.warnings.some((warning) => /not installed/i.test(warning)));
  assert.deepEqual(snapshot.dataBoundary, DATA_BOUNDARY);
});

test("missing authentication maps to AUTH_REQUIRED for reads and writes", async () => {
  const { runner } = fakeRunner((call) => {
    if (call.command === "gh" && call.args[0] === "--version") return ok("gh version 2.62.0");
    if (call.command === "gh" && call.args[0] === "auth") {
      return fail("You are not logged into any GitHub hosts. Run `gh auth login` to authenticate.");
    }
    return undefined;
  });
  const detection = await detectGitHubEnvironment({ runner });
  assert.equal(detection.ghInstalled, true);
  assert.equal(detection.auth.authenticated, false);
  assert.equal(detection.error?.code, "AUTH_REQUIRED");
  assert.ok(!detection.warnings.join(" ").includes("ghp_"));

  const tracker = createGitHubTracker({ runner });
  await assert.rejects(() => tracker.listIssues(), isDomainErrorWithCode("AUTH_REQUIRED"));
  const create = await tracker.createIssue({ title: "X", description: "Y" });
  assert.equal(create.ok, false);
  if (!create.ok) assert.equal(create.error.code, "AUTH_REQUIRED");
  const snapshot = await tracker.snapshot();
  assert.equal(snapshot.degraded, true);
  assert.equal(snapshot.capabilities.read, false);
});

test("detection resolves the second remote when origin is not GitHub", async () => {
  const remotes = [
    "origin\thttps://gitlab.com/acme/repo.git (fetch)",
    "upstream\tgit@github.com:acme/deck.git (fetch)"
  ].join("\n");
  const base = standardDetection(repoJson({ full_name: "acme/deck" }));
  const { runner, calls } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null && api.endpoint === "repos/acme/deck") return ok(repoJson({ full_name: "acme/deck" }));
    if (call.command === "git" && call.args[0] === "remote") return ok(remotes);
    return base(call);
  });
  const tracker = createGitHubTracker({ runner });
  const detection = await tracker.detect();
  assert.equal(detection.ghInstalled, true);
  assert.equal(detection.ghVersion, "2.62.0");
  assert.equal(detection.auth.user, "tester");
  assert.equal(detection.repository?.slug, "acme/deck");
  assert.equal(detection.repository?.remoteName, "upstream");
  assert.equal(detection.capabilities.read, true);
  assert.equal(detection.capabilities.write, true);
  assert.ok(calls.some((call) => apiInfo(call)?.endpoint === "repos/acme/deck"));
  assert.ok(!calls.some((call) => apiInfo(call)?.endpoint === "repos/acme/repo"));
});

test("read-only and archived repositories reject writes before any API mutation", async () => {
  for (const repo of [
    repoJson({ permissions: { admin: false, maintain: false, push: false, triage: false, pull: true } }),
    repoJson({
      permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
      archived: true
    })
  ]) {
    const base = standardDetection(repo);
    const { runner, calls } = fakeRunner(base);
    const tracker = createGitHubTracker({ runner });
    const detection = await tracker.detect();
    assert.equal(detection.capabilities.read, true);
    assert.equal(detection.capabilities.write, false);
    assert.equal(detection.capabilities.comments, false);
    assert.match(detection.capabilities.reason ?? "", /read-only/i);

    const create = await tracker.createIssue({ title: "Blocked", description: "Body" });
    const update = await tracker.updateIssue({ id: "1", title: "Blocked" });
    const comment = await tracker.addComment({ issueId: "1", body: "Nope" });
    for (const result of [create, update, comment]) {
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "READ_ONLY");
    }
    assert.equal(
      calls.some((call) => {
        const api = apiInfo(call);
        return api !== null && (api.method === "POST" || api.method === "PATCH");
      }),
      false
    );
    const snapshot = await tracker.snapshot();
    assert.equal(snapshot.capabilities.write, false);
    assert.match(snapshot.capabilities.reason ?? "", /read-only/i);
  }
});

test("triage users can comment but cannot create issues", async () => {
  const base = standardDetection(
    repoJson({ permissions: { admin: false, maintain: false, push: false, triage: true, pull: true } })
  );
  const { runner, calls } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null && api.method === "POST" && api.endpoint === "repos/acme/repo/issues/5/comments") {
      return ok({ id: 901 });
    }
    if (api !== null && api.method === "POST" && api.endpoint === "repos/acme/repo/issues") {
      return ok(rawIssue(6));
    }
    return base(call);
  });
  const tracker = createGitHubTracker({ runner });
  const create = await tracker.createIssue({ title: "No", description: "No" });
  assert.equal(create.ok, false);
  if (!create.ok) assert.equal(create.error.code, "READ_ONLY");

  const comment = await tracker.addComment({ issueId: "5", body: "Allowed comment" });
  assert.deepEqual(comment, { ok: true, id: "901" });
  const commentCall = calls.find((call) => apiInfo(call)?.endpoint.endsWith("/issues/5/comments"));
  assert.ok(commentCall);
  assert.deepEqual(readJsonStdin(commentCall), { body: "Allowed comment" });
});

test("listIssues paginates, filters PRs and closed issues, applies filters and sorts stably", async () => {
  const pages = new Map<number, unknown[]>([
    [
      1,
      [
        rawIssue(5, { title: "Issue five", labels: ["bug"] }),
        rawIssue(9, {
          title: "Pull request nine",
          html_url: "https://github.com/acme/repo/pull/9",
          pull_request: { url: "https://api.github.com/repos/acme/repo/pulls/9" }
        })
      ]
    ],
    [
      2,
      [
        rawIssue(2, {
          title: "Issue two",
          labels: [{ name: "status:in-progress" }, { name: "explore-map" }],
          body: "Has a body"
        }),
        rawIssue(7, { title: "Issue seven", labels: ["blocked"], body: "Contains needle" })
      ]
    ],
    [3, [rawIssue(1, { title: "Closed one", state: "closed", labels: ["bug"] })]]
  ]);
  const base = standardDetection();
  const { runner, calls } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null && api.method === "GET" && api.endpoint.startsWith("repos/acme/repo/issues?")) {
      const params = queryOf(api.endpoint);
      return ok(pages.get(Number(params.get("page"))) ?? []);
    }
    return base(call);
  });
  const tracker = createGitHubTracker({ runner, perPage: 2 });
  const issues = await tracker.listIssues();
  assert.deepEqual(issues.map((issue) => issue.id), ["7", "5", "2"]);
  assert.ok(issues.every((issue) => issue.dataTrust === "external-untrusted"));
  const two = issues.find((issue) => issue.id === "2");
  assert.equal(two?.kind, "explore-map");
  assert.equal(two?.status, "in_progress");
  assert.deepEqual(two?.labels, ["explore-map", "status:in-progress"]);
  assert.equal(issues.find((issue) => issue.id === "7")?.status, "blocked");
  assert.equal(issues.find((issue) => issue.id === "7")?.summary, "Contains needle");

  const listCalls = calls.filter((call) => apiInfo(call)?.endpoint.startsWith("repos/acme/repo/issues?"));
  assert.equal(listCalls.length, 3);
  const firstParams = queryOf(apiInfo(listCalls[0] as RecordedCall)?.endpoint ?? "");
  assert.equal(firstParams.get("state"), "open");
  assert.equal(firstParams.get("per_page"), "2");
  assert.equal(firstParams.get("page"), "1");
  assert.equal(firstParams.get("sort"), "created");
  assert.equal(firstParams.get("direction"), "desc");

  const filtered = await tracker.listIssues({
    state: "all",
    label: "bug",
    kind: "issue",
    search: "closed",
    limit: 5
  });
  assert.deepEqual(filtered.map((issue) => issue.id), ["1"]);
  const filteredCall = calls
    .filter((call) => apiInfo(call)?.endpoint.startsWith("repos/acme/repo/issues?"))
    .at(-1);
  assert.ok(filteredCall);
  const filteredParams = queryOf(apiInfo(filteredCall)?.endpoint ?? "");
  assert.equal(filteredParams.get("state"), "all");
  assert.equal(filteredParams.get("labels"), "bug");

  await assert.rejects(() => tracker.listIssues({ limit: 0 }), isDomainErrorWithCode("VALIDATION"));
});

test("snapshot builds maps, labels and capabilities from GitHub issues", async () => {
  const issues = [
    rawIssue(10, { title: "Explore map", labels: ["explore-map"] }),
    rawIssue(11, { title: "Child issue", parent: { number: 10, title: "Explore map" }, labels: ["bug"] }),
    rawIssue(12, { title: "Implement map", labels: ["implement-map"], state: "closed" })
  ];
  const base = standardDetection();
  const { runner } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null && api.method === "GET" && api.endpoint.startsWith("repos/acme/repo/issues?")) {
      return ok(issues);
    }
    return base(call);
  });
  const workspace = {
    root: "C:\\work\\repo",
    displayPath: "C:\\work\\repo",
    isGitRepository: true,
    name: "repo",
    dataTrust: "local-workspace" as const
  };
  const fixedNow = new Date("2026-12-17T00:00:00.000Z");
  const tracker = createGitHubTracker({ runner, workspace, now: () => fixedNow });
  const snapshot = await tracker.snapshot({ includeClosed: false });
  assert.equal(snapshot.backend, "github");
  assert.equal(snapshot.generatedAt, "2026-12-17T00:00:00.000Z");
  assert.deepEqual(snapshot.workspace, workspace);
  assert.deepEqual(snapshot.issues.map((issue) => issue.id), ["11", "10"]);
  assert.deepEqual(snapshot.maps, [
    {
      id: "10",
      title: "Explore map",
      kind: "explore-map",
      path: null,
      issueIds: ["11"],
      dataTrust: "external-untrusted"
    }
  ]);
  assert.deepEqual(snapshot.labels, ["bug", "explore-map"]);
  assert.equal(snapshot.degraded, false);
  assert.equal(snapshot.capabilities.read, true);
  assert.equal(snapshot.capabilities.write, true);
  assert.deepEqual(snapshot.dataBoundary, DATA_BOUNDARY);
});

test("getIssue and listComments parse relations, acceptance and paginated comments", async () => {
  const base = standardDetection();
  let commentPageTwoRequested = false;
  const { runner } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null) {
      const endpoint = api.endpoint;
      if (api.method === "GET" && endpoint === "repos/acme/repo/issues/7") {
        return ok(
          rawIssue(7, {
            title: "Relation issue",
            body: "Intro paragraph\n\n## 验收标准\n\n- [ ] works\n- [x] done",
            labels: ["status:ready"],
            html_url: "https://github.com/acme/repo/issues/7"
          })
        );
      }
      if (api.method === "GET" && endpoint === "repos/acme/repo/issues/7/parent") {
        return ok(rawIssue(3, { title: "Parent map" }));
      }
      if (api.method === "GET" && endpoint.startsWith("repos/acme/repo/issues/7/sub_issues?")) {
        return ok([rawIssue(8, { title: "Child task" })]);
      }
      if (api.method === "GET" && endpoint.startsWith("repos/acme/repo/issues/7/dependencies/blocked_by?")) {
        return ok([rawIssue(9, { title: "Blocker" })]);
      }
      if (api.method === "GET" && endpoint.startsWith("repos/acme/repo/issues/7/dependencies/blocking?")) {
        return fail("HTTP 404: Not Found");
      }
      if (api.method === "GET" && endpoint.startsWith("repos/acme/repo/issues/7/comments?")) {
        const page = Number(queryOf(endpoint).get("page"));
        if (page === 1) {
          return ok([
            {
              id: 102,
              user: { login: "bob" },
              body: "Second",
              created_at: "2025-01-02T10:02:00Z",
              updated_at: "2025-01-02T10:03:00Z"
            },
            { id: 101, user: { login: "alice" }, body: "First", created_at: "2025-01-02T10:01:00Z" }
          ]);
        }
        commentPageTwoRequested = true;
        return ok([{ id: 103, user: { login: "carol" }, body: "Third", created_at: "2025-01-02T10:04:00Z" }]);
      }
    }
    return base(call);
  });
  const tracker = createGitHubTracker({ runner, perPage: 2 });
  const detail = await tracker.getIssue("#7");
  assert.equal(detail.id, "7");
  assert.equal(detail.title, "Relation issue");
  assert.equal(detail.author, "octocat");
  assert.equal(detail.description, "Intro paragraph\n\n## 验收标准\n\n- [ ] works\n- [x] done");
  assert.deepEqual(detail.acceptance, ["works", "done"]);
  assert.deepEqual(detail.blockedBy, ["9"]);
  assert.equal(detail.parentId, "3");
  assert.equal(detail.status, "blocked");
  assert.equal(detail.dataTrust, "external-untrusted");
  assert.match(detail.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    detail.relations.map((relation) => [relation.type, relation.id]),
    [
      ["parent", "3"],
      ["child", "8"],
      ["blocked_by", "9"]
    ]
  );
  assert.deepEqual(detail.comments.map((comment) => comment.id), ["101", "102", "103"]);
  assert.deepEqual(detail.comments.map((comment) => comment.author), ["alice", "bob", "carol"]);
  assert.ok(detail.comments.every((comment) => comment.dataTrust === "external-untrusted"));
  assert.equal(commentPageTwoRequested, true);

  const comments = await tracker.listComments("7");
  assert.deepEqual(comments.map((comment) => comment.body), ["First", "Second", "Third"]);
});

test("writes pass JSON payloads, guard conflicts, update status labels and add relations", async () => {
  const base = standardDetection();
  let patchCount = 0;
  const writes: Array<{ method: string; endpoint: string; payload: Record<string, unknown> }> = [];
  const currentIssue = rawIssue(42, {
    id: 4200,
    title: "Original",
    body: "Original body\n\n## 验收标准\n\n- [ ] old",
    labels: ["bug"],
    updated_at: "2025-01-01T00:00:00Z"
  });
  const { runner, calls } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null) {
      const { method, endpoint } = api;
      if (method === "GET" && endpoint === "repos/acme/repo/issues/42") return ok(currentIssue);
      if (method === "GET" && endpoint === "repos/acme/repo/issues/9") return ok(rawIssue(9, { id: 900 }));
      if (method === "GET" && endpoint.startsWith("repos/acme/repo/issues/42/comments?")) return ok([]);
      if (method === "GET" && endpoint.startsWith("repos/acme/repo/issues/42/")) {
        return fail("HTTP 404: Not Found");
      }
      if (method === "POST" && endpoint === "repos/acme/repo/issues") {
        const payload = readJsonStdin(call);
        writes.push({ method, endpoint, payload });
        return ok(
          rawIssue(50, {
            id: 5000,
            title: payload.title,
            body: payload.body,
            labels: payload.labels,
            updated_at: "2025-02-01T00:00:00Z"
          })
        );
      }
      if (method === "POST" && endpoint === "repos/acme/repo/issues/3/sub_issues") {
        writes.push({ method, endpoint, payload: readJsonStdin(call) });
        return ok({});
      }
      if (method === "POST" && endpoint === "repos/acme/repo/issues/50/dependencies/blocked_by") {
        writes.push({ method, endpoint, payload: readJsonStdin(call) });
        return ok({});
      }
      if (method === "POST" && endpoint === "repos/acme/repo/issues/42/comments") {
        writes.push({ method, endpoint, payload: readJsonStdin(call) });
        return ok({ id: 777 });
      }
      if (method === "PATCH" && endpoint === "repos/acme/repo/issues/42") {
        patchCount += 1;
        const payload = readJsonStdin(call);
        writes.push({ method, endpoint, payload });
        return ok({ ...currentIssue, ...payload, updated_at: "2025-03-01T00:00:00Z" });
      }
    }
    return base(call);
  });
  const tracker = createGitHubTracker({ runner });

  const created = await tracker.createIssue({
    title: "Created issue",
    description: "Created body",
    kind: "explore-map",
    labels: ["bug"],
    acceptance: ["works", "is tested"],
    parentId: "3",
    blockedBy: ["9"]
  });
  assert.equal(created.ok, true);
  if (created.ok) {
    assert.equal(created.id, "50");
    assert.match(created.fingerprint ?? "", /^[0-9a-f]{64}$/);
  }

  const createWrite = writes.find((entry) => entry.method === "POST" && entry.endpoint === "repos/acme/repo/issues");
  assert.ok(createWrite);
  assert.equal(createWrite.payload.title, "Created issue");
  assert.deepEqual(createWrite.payload.labels, ["bug", "explore-map"]);
  assert.match(String(createWrite.payload.body), /## 验收标准/);
  assert.match(String(createWrite.payload.body), /- \[ \] works/);
  const subIssueWrite = writes.find((entry) => entry.endpoint === "repos/acme/repo/issues/3/sub_issues");
  assert.deepEqual(subIssueWrite?.payload, { sub_issue_id: 5000 });
  const dependencyWrite = writes.find((entry) => entry.endpoint === "repos/acme/repo/issues/50/dependencies/blocked_by");
  assert.deepEqual(dependencyWrite?.payload, { issue_id: 900 });

  const commented = await tracker.addComment({ issueId: "#42", body: "Hello **world**", author: "ignored" });
  assert.deepEqual(commented, { ok: true, id: "777" });
  const commentWrite = writes.find((entry) => entry.endpoint === "repos/acme/repo/issues/42/comments");
  assert.deepEqual(commentWrite?.payload, { body: "Hello **world**" });

  const before = await tracker.getIssue("42");
  const updated = await tracker.updateIssue({
    id: "42",
    title: "Updated title",
    status: "in_progress",
    labels: ["bug", "status:blocked"],
    acceptance: ["new criterion"],
    expectedFingerprint: before.fingerprint
  });
  assert.equal(updated.ok, true);
  if (updated.ok) {
    assert.equal(updated.id, "42");
    assert.notEqual(updated.fingerprint, before.fingerprint);
  }
  const patch = writes.find((entry) => entry.method === "PATCH");
  assert.ok(patch);
  assert.equal(patch.payload.title, "Updated title");
  assert.equal(patch.payload.state, "open");
  assert.deepEqual(patch.payload.labels, ["bug", "status:in-progress"]);
  assert.match(String(patch.payload.body), /- \[ \] new criterion/);
  assert.doesNotMatch(String(patch.payload.body), /- \[ \] old/);
  assert.equal(patchCount, 1);

  const conflict = await tracker.updateIssue({
    id: "42",
    title: "Must not be written",
    expectedFingerprint: "deadbeef"
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.error.code, "CONFLICT");
  assert.equal(patchCount, 1);
  assert.ok(calls.some((call) => apiInfo(call)?.endpoint === "repos/acme/repo/issues/9"));
  assert.ok(writes.every((entry) => calls.some((call) => call.options?.stdin !== undefined)));
});

test("errors map to RATE_LIMITED, TIMEOUT, NETWORK and NOT_FOUND with redacted messages", async () => {
  const base = standardDetection();
  let mode: "rate" | "timeout" | "network" | "notFound" = "rate";
  const { runner } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null && api.method === "GET" && api.endpoint.startsWith("repos/acme/repo/issues?")) {
      if (mode === "rate") {
        return fail(
          "HTTP 403: API rate limit exceeded for ghp_FAKE_SECRET_123456789\nAuthorization: Bearer gho_ANOTHER_SECRET\nCookie: session=super-secret-cookie"
        );
      }
      if (mode === "timeout") {
        return fail("request timed out", { timedOut: true, errorCode: "ETIMEDOUT", exitCode: 124 });
      }
      if (mode === "network") return fail("dial tcp: lookup api.github.com: no such host");
      return fail("HTTP 500: server error");
    }
    if (api !== null && api.method === "GET" && api.endpoint === "repos/acme/repo/issues/404") {
      return fail("HTTP 404: Not Found");
    }
    return base(call);
  });
  const tracker = createGitHubTracker({ runner });

  await assert.rejects(
    () => tracker.listIssues(),
    (error: unknown) => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.code, "RATE_LIMITED");
      assert.equal(error.retryable, true);
      assert.ok(!error.message.includes("FAKE_SECRET"));
      assert.ok(!error.message.includes("ANOTHER_SECRET"));
      assert.ok(!error.message.includes("super-secret-cookie"));
      assert.ok(error.message.includes("[REDACTED]"));
      return true;
    }
  );
  const snapshot = await tracker.snapshot();
  assert.equal(snapshot.degraded, true);
  assert.ok(snapshot.warnings.every((warning) => !warning.includes("FAKE_SECRET")));
  assert.ok(snapshot.warnings.some((warning) => warning.includes("[REDACTED]")));

  mode = "timeout";
  await assert.rejects(
    () => tracker.listIssues(),
    (error: unknown) => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.code, "TIMEOUT");
      assert.equal(error.retryable, true);
      return true;
    }
  );
  mode = "network";
  await assert.rejects(
    () => tracker.listIssues(),
    (error: unknown) => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.code, "NETWORK");
      assert.equal(error.retryable, true);
      return true;
    }
  );
  mode = "notFound";
  await assert.rejects(() => tracker.getIssue("404"), isDomainErrorWithCode("NOT_FOUND"));
  await assert.rejects(() => tracker.listIssues(), isDomainErrorWithCode("NETWORK"));

  const redacted = redactGitHubText(
    "Authorization: Bearer ghx_secret\nCookie: session=abc\nhttps://user:pass@github.com/o/r?token=xyz&x=1"
  );
  assert.ok(!redacted.includes("ghx_secret"));
  assert.ok(!redacted.includes("session=abc"));
  assert.ok(!redacted.includes("user:pass"));
  assert.ok(!redacted.includes("token=xyz"));
});

test("write errors return disposition with sanitized validation details", async () => {
  const base = standardDetection();
  const { runner } = fakeRunner((call) => {
    const api = apiInfo(call);
    if (api !== null && api.method === "POST" && api.endpoint === "repos/acme/repo/issues") {
      return fail(
        "HTTP 422 Validation Failed\nAuthorization: Bearer ghp_WRITE_SECRET_123456\nCookie: session=write-cookie"
      );
    }
    return base(call);
  });
  const tracker = createGitHubTracker({ runner });
  const result = await tracker.createIssue({ title: "Bad", description: "Payload" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "VALIDATION");
    assert.ok(!result.error.message.includes("WRITE_SECRET"));
    assert.ok(!result.error.message.includes("write-cookie"));
    assert.ok(result.error.message.includes("[REDACTED]"));
  }
  const emptyTitle = await tracker.createIssue({ title: "   ", description: "Payload" });
  assert.equal(emptyTitle.ok, false);
  if (!emptyTitle.ok) assert.equal(emptyTitle.error.code, "VALIDATION");
  const emptyComment = await tracker.addComment({ issueId: "1", body: "   " });
  assert.equal(emptyComment.ok, false);
  if (!emptyComment.ok) assert.equal(emptyComment.error.code, "VALIDATION");
});
