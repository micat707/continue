import * as vscode from "vscode";

import { getTheme } from "./util/getTheme";
import { getExtensionVersion, getvsCodeUriScheme } from "./util/util";
import { getExtensionUri, getNonce, getUniqueId } from "./util/vscode";
import { VsCodeWebviewProtocol } from "./webviewProtocol";
import { bootPerf } from "./util/bootPerf";

import type { FileEdit } from "core";

export class ContinueGUIWebviewViewProvider
  implements vscode.WebviewViewProvider
{
  public static readonly viewType = "continue.continueGUIView";
  public webviewProtocol: VsCodeWebviewProtocol;

  public get isReady(): boolean {
    return !!this.webview;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void | Thenable<void> {
    this.webviewProtocol.webview = webviewView.webview;
    this._webviewView = webviewView;
    this._webview = webviewView.webview;
    // Pointer follows visibility: while a full-screen panel is open it owns
    // the shared protocol (getSidebarContent re-assigns it); when the sidebar
    // is shown again, take the pointer back so commands and inbound messages
    // reach the sidebar instead of the full-screen panel.
    webviewView.onDidChangeVisibility((visible) => {
      if (visible) {
        this.webviewProtocol.webview = webviewView.webview;
      }
    });
    console.log(
      `[webviewDiag] resolve t=${Date.now()} windowId=${this.windowId} visible=${webviewView.visible}`,
    );
    bootPerf("GUI webview: resolveWebviewView enter");
    webviewView.onDidChangeVisibility((visible) => {
      console.log(
        `[webviewDiag] visibility t=${Date.now()} windowId=${this.windowId} visible=${visible}`,
      );
    });
    const html = this.getSidebarContent(this.extensionContext, webviewView);
    webviewView.webview.html = html;
    console.log(
      `[webviewDiag] html assigned t=${Date.now()} windowId=${this.windowId} length=${html.length}`,
    );
    bootPerf("GUI webview: HTML assigned");
  }

  private _webview?: vscode.Webview;
  private _webviewView?: vscode.WebviewView;

  get isVisible() {
    return this._webviewView?.visible;
  }

  get webview() {
    return this._webview;
  }

  public resetWebviewProtocolWebview(): void {
    if (!this._webview) {
      console.warn("no webview found during reset");
      return;
    }
    this.webviewProtocol.webview = this._webview;
  }

  sendMainUserInput(input: string) {
    this.webview?.postMessage({
      type: "userInput",
      input,
    });
  }

  constructor(
    private readonly windowId: string,
    private readonly extensionContext: vscode.ExtensionContext,
  ) {
    this.webviewProtocol = new VsCodeWebviewProtocol();
  }

  getSidebarContent(
    context: vscode.ExtensionContext | undefined,
    panel: vscode.WebviewPanel | vscode.WebviewView,
    page: string | undefined = undefined,
    edits: FileEdit[] | undefined = undefined,
    isFullScreen = false,
  ): string {
    const extensionUri = getExtensionUri();
    let scriptUri: string;
    let styleMainUri: string;
    const vscMediaUrl: string = panel.webview
      .asWebviewUri(vscode.Uri.joinPath(extensionUri, "gui"))
      .toString();

    const forceBundledGui = process.env.CONTINUE_GUI_USE_BUNDLE === "1";
    const inDevelopmentMode =
      context?.extensionMode === vscode.ExtensionMode.Development &&
      !forceBundledGui;
    console.log(
      `[webviewDiag] gui source t=${Date.now()} mode=${inDevelopmentMode ? "vite-dev" : "bundled"} force=${forceBundledGui}`,
    );
    if (inDevelopmentMode) {
      scriptUri = "http://127.0.0.1:5173/src/main.tsx";
      styleMainUri = "http://127.0.0.1:5173/src/index.css";
    } else {
      scriptUri = panel.webview
        .asWebviewUri(vscode.Uri.joinPath(extensionUri, "gui/assets/index.js"))
        .toString();
      styleMainUri = panel.webview
        .asWebviewUri(vscode.Uri.joinPath(extensionUri, "gui/assets/index.css"))
        .toString();
    }

    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(extensionUri, "gui"),
        vscode.Uri.joinPath(extensionUri, "assets"),
      ],
      enableCommandUris: true,
      portMapping: [
        {
          webviewPort: 65433,
          extensionHostPort: 65433,
        },
      ],
    };

    const nonce = getNonce();

    const currentTheme = getTheme();
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("workbench.colorTheme") ||
        e.affectsConfiguration("window.autoDetectColorScheme") ||
        e.affectsConfiguration("window.autoDetectHighContrast") ||
        e.affectsConfiguration("workbench.preferredDarkColorTheme") ||
        e.affectsConfiguration("workbench.preferredLightColorTheme") ||
        e.affectsConfiguration("workbench.preferredHighContrastColorTheme") ||
        e.affectsConfiguration("workbench.preferredHighContrastLightColorTheme")
      ) {
        // Send new theme to GUI to update embedded Monaco themes
        void this.webviewProtocol?.request("setTheme", { theme: getTheme() });
      }
    });

    this.webviewProtocol.webview = panel.webview;

    return `<!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <script>const vscode = acquireVsCodeApi();</script>
        <link href="${styleMainUri}" rel="stylesheet">

        <title>Continue</title>
      </head>
      <body style="background-color: var(--vscode-editor-background, #211d25)">
        <div id="root">
          <style>
            @keyframes kiro-session-spin { to { transform: rotate(360deg); } }
          </style>
          <div
            style="position:fixed;inset:0;z-index:1000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;background:var(--vscode-editor-background,#211d25);color:var(--vscode-focusBorder,#9e61ff);font-family:var(--vscode-font-family,sans-serif);font-size:13px"
          >
            <div
              style="width:28px;height:28px;border-radius:50%;border:2px solid rgba(158,100,255,0.25);border-top-color:currentColor;animation:kiro-session-spin 0.8s linear infinite"
            ></div>
            <span>Loading</span>
          </div>
        </div>

        ${
          inDevelopmentMode
            ? `<script type="module">
          import RefreshRuntime from "http://127.0.0.1:5173/@react-refresh"
          RefreshRuntime.injectIntoGlobalHook(window)
          window.$RefreshReg$ = () => {}
          window.$RefreshSig$ = () => (type) => type
          window.__vite_plugin_react_preamble_installed__ = true
          </script>`
            : ""
        }

        <script>localStorage.setItem("ide", '"vscode"')</script>
        <script>localStorage.setItem("vsCodeUriScheme", '"${getvsCodeUriScheme()}"')</script>
        <script>localStorage.setItem("extensionVersion", '"${getExtensionVersion()}"')</script>
        <script>window.windowId = "${this.windowId}"</script>
        <script>window.vscMachineId = "${getUniqueId()}"</script>
        <script>window.vscMediaUrl = "${vscMediaUrl}"</script>
        <script>window.ide = "vscode"</script>
        <script>window.fullColorTheme = ${JSON.stringify(currentTheme)}</script>
        <script>window.colorThemeName = "dark-plus"</script>
        <script>window.workspacePaths = ${JSON.stringify(
          vscode.workspace.workspaceFolders?.map((folder) =>
            folder.uri.toString(),
          ) || [],
        )}</script>
        <script>window.isFullScreen = ${isFullScreen}</script>

        <!-- The app module script must come AFTER all window.* assignments:
             getWorkspacePersistKey() reads window.workspacePaths at load time;
             running it before the assignment collapses the persist key to
             root_ws_none and loses the selected session on reopen. -->
        <script type="module" nonce="${nonce}" src="${scriptUri}"></script>

        ${
          edits
            ? `<script>window.edits = ${JSON.stringify(edits)}</script>`
            : ""
        }
        <script>window.initialRoute = "${page ?? "/"}"</script>
      </body>
    </html>`;
  }
}
