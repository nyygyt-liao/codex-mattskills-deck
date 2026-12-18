export const MAX_DEEP_LINK_PROMPT_LENGTH = 6000;
export const MAX_DEEP_LINK_PATH_LENGTH = 32767;

export interface NewThreadDeepLinkInput {
  path: string;
  prompt?: string;
}

/**
 * Builds the experimental `codex://threads/new` deep link.
 * Spaces are percent-encoded as `%20` (not `+`) to stay friendly to URI handlers.
 */
export function buildNewThreadDeepLink(input: NewThreadDeepLinkInput): string {
  const targetPath = input.path.trim();
  if (targetPath.length === 0) {
    throw new Error("A non-empty workspace path is required for a new-thread deep link.");
  }
  if (targetPath.length > MAX_DEEP_LINK_PATH_LENGTH) {
    throw new Error(`Workspace path is too long for a deep link (${targetPath.length} > ${MAX_DEEP_LINK_PATH_LENGTH} characters).`);
  }
  if (/[\u0000-\u001f\u007f]/.test(targetPath)) {
    throw new Error("Workspace path must not contain control characters.");
  }
  const prompt = input.prompt ?? "";
  if (prompt.length > MAX_DEEP_LINK_PROMPT_LENGTH) {
    throw new Error(
      `Prompt is too long for a deep link (${prompt.length} > ${MAX_DEEP_LINK_PROMPT_LENGTH} characters).`
    );
  }
  const query = [`path=${encodeURIComponent(targetPath)}`];
  if (prompt.length > 0) {
    query.push(`prompt=${encodeURIComponent(prompt)}`);
  }
  return `codex://threads/new?${query.join("&")}`;
}

export interface ParsedNewThreadDeepLink {
  kind: "new";
  path: string;
  prompt: string;
}

export function parseNewThreadDeepLink(raw: string): ParsedNewThreadDeepLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "codex:" || url.hostname !== "threads" || url.pathname.replace(/\/+$/, "") !== "/new") {
    return null;
  }
  const path = url.searchParams.get("path");
  if (path === null || path.trim().length === 0) {
    return null;
  }
  return { kind: "new", path, prompt: url.searchParams.get("prompt") ?? "" };
}
