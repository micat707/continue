import * as vscode from "vscode";

/**
 * Lightweight shared state for the full-screen GUI.
 *
 * Kept separate from commands.ts because VsCodeMessenger only needs to call
 * `openFullScreenGUIImpl`; importing that from commands.ts pulled the entire
 * deepagents/langchain command graph into startup.
 */
export const fullScreenGuiBridge = {
  fullScreenPanel: undefined as vscode.WebviewPanel | undefined,

  openFullScreenGUIImpl: undefined as
    | ((page?: string) => Promise<void>)
    | undefined,

  getFullScreenTab() {
    const tabs = vscode.window.tabGroups.all.flatMap(
      (tabGroup) => tabGroup.tabs,
    );
    return tabs.find((tab) =>
      (tab.input as any)?.viewType?.endsWith("continue.continueGUIView"),
    );
  },
};
