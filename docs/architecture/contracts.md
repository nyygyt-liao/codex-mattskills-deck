# MattSkills Deck contracts (schema v1)

This document fixes the import boundaries and shared contracts used by tickets #2–#16.

## Module ownership

| Area | Path | Owner ticket |
| --- | --- | --- |
| Shared contracts | `src/contracts/**` | #2 |
| Workspace/path safety, atomic text IO | `src/workspace/**` | #2 |
| Plugin data storage | `src/storage/**` | #2 |
| Codex bridge (sessions, app-server, deep links) | `src/codexBridge/**` | #3 |
| Markdown tracker | `src/tracker/markdown/**` | #4 |
| Skills, prompts, env checks, settings | `src/skills/**`, `src/prompts/**`, `src/env/**`, `src/settings/**` | #5 |
| UI | `src/app/**` | #6, #9, #11, #14, #15 |
| GitHub tracker | `src/tracker/github/**` | #7 |
| Git core | `src/git/core/**` | #8 |
| WorkRoute, setup wizard | `src/workroute/**`, `src/setup/**` | #10 |
| GitLab tracker | `src/tracker/gitlab/**` | #12 |
| Advanced Git | `src/git/advanced/**` | #13 |
| i18n, update/compat, packaging | `src/i18n/**`, `src/update/**`, `scripts/**` | #14 |
| MCP tools | `src/server/**` | #9, #11, #15 |

Implementation modules import shared types from `src/contracts/index.ts`. They do not import `src/app/**` or `src/server/**`.

## Compatibility rules

- `CONTRACTS_SCHEMA_VERSION` and `SETTINGS_SCHEMA_VERSION` are integer schema versions. Breaking shape changes increment the version and add a migration in `src/settings` or `src/update`.
- All contracts are JSON-serialisable; no class instances, functions or `Date` objects cross an MCP tool boundary.
- `dataTrust` is mandatory on external repository text. `DATA_BOUNDARY.trusted` is always `false`.
- Tracker backends implement `TrackerBackend`. Write methods return `WriteDisposition` instead of throwing for expected read-only/conflict outcomes.
- Errors crossing tool boundaries use `DomainError` codes and `errorEnvelope`.
- MCP tools return a human-readable text summary plus `structuredContent` carrying `dataBoundary`.
