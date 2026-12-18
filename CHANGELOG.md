# Changelog

## 0.3.0 — Phase 3 candidate

- **Trackers**: local Markdown (frontmatter, acceptance criteria, comments, relations, templates, fingerprint conflict checks, atomic CRLF-preserving writes), GitHub via `gh`, GitLab via `glab`; all writes require preview + confirmation token.
- **Phase 1**: task board, issue detail/comments, 27-skill catalog and details, explore/implement/execute/skill/workflow-init prompts with data-boundary notes, environment checks, settings, read-only session metadata, `message.send` draft injection with `send: false` and clipboard fallback.
- **Phase 2**: basic Git read views and plan/confirm write operations (stage/unstage/commit/fetch/pull/push), WorkRoute aggregation, setup wizard and confirmation-gated setup writes, DSH settings migration preview/apply.
- **Phase 3**: GitLab tracker, advanced Git (stash, rebase, conflicts, diagnose, submodules, undo points, patch export), zh-CN/en-US UI dictionaries, compatibility/update checks (explicit and never auto-installing), local source packaging and package verification.
- **Security**: argv-only subprocess calls, path containment/symlink checks, redacted errors, untrusted data markers, no localhost fetch from the MCP App, inline single-file UI with restrictive CSP.

## 0.1.0 — Phase 0 prototype

- Local plugin scaffold, stdio MCP server, inline MCP App global/thread entries, 3 demo tasks, draft injection (`send: false`), read-only session JSONL parsing, short-lived `codex app-server` probe and deep link helper.
