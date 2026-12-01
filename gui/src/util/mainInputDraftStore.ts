/**
 * Per-session draft for the main chat input.
 *
 * The TipTap main editor is a single global instance (MainEditorProvider), so
 * its in-memory document is shared by every tab. Without this store, typing a
 * draft in one session and switching tabs shows the SAME text in the other.
 *
 * Kiro keeps the composer draft per conversation. We mirror that by saving the
 * editor JSON into this map whenever it changes and restoring the target
 * session's draft whenever the active session changes. No Redux changes, so
 * the heavily-wrapped sessionSlice is untouched.
 */
import type { JSONContent } from "@tiptap/react";

const drafts = new Map<string, JSONContent>();

export function setMainInputDraft(sessionId: string, json: JSONContent): void {
  drafts.set(sessionId, json);
}

export function getMainInputDraft(sessionId: string): JSONContent | undefined {
  return drafts.get(sessionId);
}

export function clearMainInputDraft(sessionId: string): void {
  drafts.delete(sessionId);
}
