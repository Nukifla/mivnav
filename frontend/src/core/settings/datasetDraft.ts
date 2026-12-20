// A cross-link into the Datasets pane that opens its "Add dataset" form
// pre-filled (Settings → mivport → "Download for offline use"). Nothing is
// saved or baked until the sailor confirms it there.

import { openSettingsCategory } from "./SettingsBrowser";

export interface DatasetDraftRequest {
  provider: string;
  /** The source to start on, for a provider with several. */
  implementation?: string;
}

// The pane mounts only once it is opened, so the request waits here for it.
let pending: DatasetDraftRequest | null = null;

export function openDatasetDraft(request: DatasetDraftRequest): void {
  pending = request;
  openSettingsCategory("server", "datasets");
}

/** Read-and-clear, so a later visit never reopens an old draft. */
export function takeDatasetDraft(): DatasetDraftRequest | null {
  const request = pending;
  pending = null;
  return request;
}
