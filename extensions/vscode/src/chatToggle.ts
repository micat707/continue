import * as vscode from "vscode";
import { fullScreenGuiBridge } from "./fullScreenGuiBridge";

/**
 * Toggle the chat panel:
 * - If it is open in a full-screen editor tab, close that tab.
 * - Otherwise toggle the secondary (auxiliary) sidebar, where the
 *   continue.continueGUIView webview lives.
 */
export function toggleGUI() {
  const fullScreenTab = fullScreenGuiBridge.getFullScreenTab();
  if (fullScreenTab) {
    fullScreenGuiBridge.fullScreenPanel?.dispose();
  } else {
    vscode.commands.executeCommand("workbench.action.toggleAuxiliaryBar");
  }
}
