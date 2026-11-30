import { getContinueRcPath, getTsConfigPath } from "core/util/paths";
import * as vscode from "vscode";
import { v4 as uuidv4 } from "uuid";

import { ContinueGUIWebviewViewProvider } from "../ContinueGUIWebviewViewProvider";
import { isUnsupportedPlatform } from "../util/util";

import { GlobalContext } from "core/util/GlobalContext";
import { VsCodeContinueApi } from "./api";
import setupInlineTips from "./InlineTipManager";
import { bootPerf } from "../util/bootPerf";

export async function activateExtension(context: vscode.ExtensionContext) {
  bootPerf("activateExtension: enter");
  const platformCheck = isUnsupportedPlatform();
  const globalContext = new GlobalContext();
  const hasShownUnsupportedPlatformWarning = globalContext.get(
    "hasShownUnsupportedPlatformWarning",
  );

  if (platformCheck.isUnsupported && !hasShownUnsupportedPlatformWarning) {
    const platformTarget = "windows-arm64";

    globalContext.update("hasShownUnsupportedPlatformWarning", true);
    void vscode.window.showInformationMessage(
      `Continue detected that you are using ${platformTarget}. Due to native dependencies, Continue may not be able to start`,
    );
  }

  // Add necessary files
  getTsConfigPath();
  getContinueRcPath();
  bootPerf("activateExtension: paths ready");

  // Register commands and providers
  setupInlineTips(context);
  bootPerf("activateExtension: inline tips registered");

  // Register the sidebar before loading the heavy core/deepagents module graph.
  // VS Code can then resolve the webview and start the GUI while the rest of
  // the extension is still loading.
  const windowId = uuidv4();
  const sidebar = new ContinueGUIWebviewViewProvider(windowId, context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "continue.continueGUIView",
      sidebar,
      {
        webviewOptions: { retainContextWhenHidden: true },
      },
    ),
  );
  bootPerf("activateExtension: GUI provider registered early");

  await new Promise<void>((resolve) => setImmediate(resolve));
  bootPerf("activateExtension: yielded for webview resolve");

  const { VsCodeExtension } = await import("../extension/VsCodeExtension");
  bootPerf("activateExtension: heavy VsCodeExtension import done");

  const vscodeExtension = new VsCodeExtension(context, { sidebar, windowId });
  bootPerf("activateExtension: VsCodeExtension constructed");

  // Load Continue configuration
  if (!context.globalState.get("hasBeenInstalled")) {
    void context.globalState.update("hasBeenInstalled", true);
  }

  // Register config.yaml schema. This requires the Red Hat YAML extension
  // ("redhat.vscode-yaml") to be installed, otherwise `yaml.schemas` is not a
  // registered configuration and the update throws. Only attempt it when present
  // so we don't log a scary (but harmless) error otherwise.
  const yamlExtension = vscode.extensions.getExtension("redhat.vscode-yaml");
  if (yamlExtension) {
    const yamlMatcher = ".continue/**/*.yaml";
    const yamlConfig = vscode.workspace.getConfiguration("yaml");
    const yamlSchemas = yamlConfig.get<object>("schemas", {});

    const newPath = vscode.Uri.joinPath(
      context.extension.extensionUri,
      "config-yaml-schema.json",
    ).toString();

    // Fire-and-forget: registering the schema writes VS Code global settings
    // and measured ~910ms on startup. It has nothing to do with activating the
    // GUI, so never block `activate()` on it.
    void yamlConfig
      .update(
        "schemas",
        {
          ...yamlSchemas,
          [newPath]: [yamlMatcher],
        },
        vscode.ConfigurationTarget.Global,
      )
      .then(
        () => bootPerf("activateExtension: yaml schema done"),
        (error) =>
          console.error(
            "Failed to register Continue config.yaml schema",
            error,
          ),
      );
  }

  bootPerf("activateExtension: yaml schema scheduled (non-blocking)");
  const api = new VsCodeContinueApi(vscodeExtension);
  const continuePublicApi = {
    registerCustomContextProvider: api.registerCustomContextProvider.bind(api),
  };

  // MicatCode deep links: micat-spec://<name>, micat-steering://<name>, etc.
  // Open the corresponding Workspace feature page in the GUI with that item selected.
  const MICAT_DEEP_LINK_ROUTES: Record<string, string> = {
    spec: "specs",
    steering: "steering",
    hooks: "hooks",
    power: "power",
  };
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri(uri: vscode.Uri) {
        const schemeMatch = uri.scheme.match(/^micat-(.+)$/);
        if (!schemeMatch) {
          return;
        }
        const route = MICAT_DEEP_LINK_ROUTES[schemeMatch[1]];
        if (!route) {
          return;
        }
        const name = decodeURIComponent(uri.path.replace(/^\//, ""));
        void vscode.commands.executeCommand(
          "continue.navigateTo",
          `/${route}?name=${encodeURIComponent(name)}`,
          false,
        );
      },
    }),
  );

  // 'export' public api-surface
  // or entire extension for testing
  return process.env.NODE_ENV === "test"
    ? {
        ...continuePublicApi,
        extension: vscodeExtension,
      }
    : continuePublicApi;
}
