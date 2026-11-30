/**
 * This is the entry point for the extension.
 */

import { setupCa } from "core/util/ca";
import * as vscode from "vscode";
import { bootPerf, bootPerfStart } from "./util/bootPerf";

export { default as buildTimestamp } from "./.buildTimestamp";

async function dynamicImportAndActivate(context: vscode.ExtensionContext) {
  bootPerf("setupCa: start");
  await setupCa();
  bootPerf("setupCa: done");
  bootPerf("dynamic import ./activation/activate: start");
  const { activateExtension } = await import("./activation/activate");
  bootPerf("dynamic import ./activation/activate: done");
  return await activateExtension(context);
}

export function activate(context: vscode.ExtensionContext) {
  bootPerfStart();
  return dynamicImportAndActivate(context).catch((e) => {
    console.log("Error activating extension: ", e);
    vscode.window
      .showWarningMessage(
        "Error activating the Continue extension.",
        "View Logs",
        "Retry",
      )
      .then((selection) => {
        if (selection === "View Logs") {
          vscode.commands.executeCommand("continue.viewLogs");
        } else if (selection === "Retry") {
          // Reload VS Code window
          vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      });
  });
}

export function deactivate() {}
