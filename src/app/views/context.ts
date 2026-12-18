import type { Translate } from "../../i18n/index.js";
import type { AppState, HostBridge, PendingConfirmation, ToastState } from "../types.js";

export interface ViewContext {
  state: AppState;
  t: Translate;
  bridge: HostBridge;
  update: (mutator: (state: AppState) => void) => void;
  run: (label: string, action: () => Promise<void>) => Promise<void>;
  toast: (kind: ToastState["kind"], text: string) => void;
  refreshSnapshot: () => Promise<void>;
  selectIssue: (id: string) => Promise<void>;
  showPrompt: (prompt: string, title: string) => void;
  injectDraft: (prompt: string, target: "active" | "new") => Promise<void>;
  copyPrompt: (prompt: string) => Promise<void>;
  requestConfirmation: (pending: PendingConfirmation) => void;
  loadGit: () => Promise<void>;
  loadWorkRoute: () => Promise<void>;
}
