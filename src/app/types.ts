import type {
  BackendId,
  EnvCheckResult,
  GitActionExecution,
  GitActionPlan,
  GitDiff,
  GitLogEntry,
  GitStatus,
  GitWorktree,
  IssueComment,
  IssueCreateInput,
  IssueDetail,
  IssueListFilter,
  IssueSummary,
  IssueUpdateInput,
  LanguageCode,
  MapSummary,
  SetupWizardState,
  Settings,
  SkillDetail,
  SkillSummary,
  WorkRouteSummary,
  WritePreviewPlan
} from "../contracts/index.js";

export type ViewKind = "global" | "thread";
export type AppTab = "tasks" | "skills" | "new" | "env" | "git" | "workroute" | "setup";

export interface SessionUi {
  sessionId: string;
  filePath?: string;
  cwd: string | null;
  createdAt: string | null;
  lastActivityAt: string | null;
  lastActivityType: string | null;
  status: string;
  startedTurns: number;
  completedTurns: number;
  malformedLines: number;
  truncated: boolean;
}

export interface SnapshotUi {
  generatedAt: string;
  view: ViewKind;
  backend: BackendId;
  workspace: { root: string; displayPath: string; isGitRepository: boolean; name: string } | null;
  maps: MapSummary[];
  issues: IssueSummary[];
  labels: string[];
  capabilities: { read: boolean; write: boolean; comments: boolean; relations: boolean; reason?: string };
  degraded: boolean;
  warnings: string[];
  sessions: SessionUi[];
  sessionsDir: string;
  scannedFiles: number;
  malformedLines: number;
  sessionErrors: string[];
  settings: Settings;
  dataBoundary: { trusted: false; note: string };
}

export interface ProbeUi {
  available: boolean;
  threadCount: number | null;
  durationMs: number;
  initialized: boolean;
  error?: string;
  testThread?: { id: string; cleanedUp: boolean; cleanupMethod: string | null };
}

export interface DraftResult {
  ok: boolean;
  via: "message.send" | "preview" | "clipboard";
  message: string;
}

export interface ToastState {
  kind: "ok" | "error" | "info";
  text: string;
}

export interface PendingConfirmation {
  title: string;
  summary: string;
  token: string;
  expiresAt: string;
  detail?: string;
  run: (token: string) => Promise<void>;
}

export interface AppState {
  tab: AppTab;
  snapshot: SnapshotUi | null;
  selectedIssueId: string | null;
  issueFilter: { status: string; label: string; search: string };
  issueDetail: IssueDetail | null;
  loading: boolean;
  error: string | null;
  busy: string | null;
  toast: ToastState | null;
  lastPrompt: string | null;
  lastPromptTitle: string | null;
  pending: PendingConfirmation | null;
  skills: SkillSummary[] | null;
  skillDetail: SkillDetail | null;
  env: EnvCheckResult | null;
  settingsDraft: Settings | null;
  newRequest: { mode: "explore" | "implement"; workspace: string; prompt: string | null };
  git: {
    status: GitStatus | null;
    diff: string | null;
    diffScope: "working" | "staged";
    log: GitLogEntry[] | null;
    worktrees: GitWorktree[] | null;
    action: "stage" | "unstage" | "commit" | "fetch" | "pull" | "push";
    paths: string;
    message: string;
    remote: string;
    branch: string;
    plan: GitActionPlan | null;
    execution: GitActionExecution | null;
    advancedAction: string;
    advancedRef: string;
    advancedIndex: string;
    advancedAck: string;
    advancedResult: unknown | null;
    advancedPlan: { confirmationToken: string; summary: string; impact: string[]; danger: string; expiresAt: string } | null;
  };
  workRoute: WorkRouteSummary | null;
  setup: {
    state: SetupWizardState;
    envOk: boolean | null;
    backend: BackendId;
    workspacePath: string;
    labels: string;
    confirmWrite: boolean;
    plan: WritePreviewPlan | null;
    applyResult: string | null;
  };
  previewTheme: "light" | "dark";
  probe: ProbeUi | null;
  deepLinkPath: string;
  deepLinkUrl: string | null;
}

export interface IssueWriteResult {
  preview?: boolean;
  requiresConfirmation?: boolean;
  confirmationToken?: string;
  expiresAt?: string;
  summary?: string;
  id?: string;
  fingerprint?: string;
  error?: { code: string; message: string };
}

export interface HostBridge {
  mode: "codex" | "preview";
  connect(onSnapshot?: (snapshot: SnapshotUi) => void): Promise<void>;
  snapshot(view: ViewKind, sessionsLimit: number): Promise<SnapshotUi>;
  issueList(filter: IssueListFilter): Promise<IssueSummary[]>;
  issueGet(id: string): Promise<IssueDetail>;
  issueCreate(input: IssueCreateInput, confirmationToken?: string): Promise<IssueWriteResult>;
  issueUpdate(input: IssueUpdateInput, confirmationToken?: string): Promise<IssueWriteResult>;
  issueComment(input: { issueId: string; body: string; author?: string }, confirmationToken?: string): Promise<IssueWriteResult>;
  promptBuild(request: {
    mode?: string;
    taskId?: string;
    skillId?: string;
    language?: LanguageCode;
    workspacePath?: string;
    backend?: BackendId;
    extraContext?: string;
  }): Promise<{ prompt: string; truncated?: boolean; dataBoundary?: { note: string } }>;
  sendDraft(prompt: string, target: "active" | "new"): Promise<DraftResult>;
  copyText(text: string): Promise<boolean>;
  probeAppServer(withTestThread: boolean): Promise<ProbeUi>;
  buildDeepLink(path: string, prompt: string): Promise<string>;
  skillList(): Promise<SkillSummary[]>;
  skillGet(id: string): Promise<SkillDetail>;
  envCheck(): Promise<EnvCheckResult>;
  settingsGet(): Promise<Settings>;
  settingsSet(patch: Partial<Settings>): Promise<Settings>;
  gitStatus(): Promise<GitStatus>;
  gitDiff(scope: "working" | "staged"): Promise<GitDiff>;
  gitLog(): Promise<GitLogEntry[]>;
  gitWorktrees(): Promise<GitWorktree[]>;
  gitAction(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  gitAdvanced(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  workRoute(): Promise<WorkRouteSummary>;
  setupTransition(state: unknown, event: Record<string, unknown>): Promise<{ state: SetupWizardState }>;
  setupWrite(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateCheck(): Promise<Record<string, unknown>>;
}
