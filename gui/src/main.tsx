// Must evaluate before any component creates a ResizeObserver: captures each
// observer's construction stack and prints it when Chromium logs the native
// "ResizeObserver loop completed with undelivered notifications." warning.
import "./util/resizeObserverDebug";
import React from "react";
import ReactDOM from "react-dom/client";
import { Provider } from "react-redux";
import { PersistGate } from "redux-persist/integration/react";
import App from "./App";
import "./index.css";
// Kiro-style theme overrides (colors + message header + tabs).
import "./kiro-theme.css";
// VS Code codicon icon font (provides .codicon glyphs used across the UI,
// e.g. the Review-changes card icons).
import "@vscode/codicons/dist/codicon.css";
import codiconFontUrl from "@vscode/codicons/dist/codicon.ttf?inline";

// The published codicon.css points its @font-face at `./codicon.ttf?<hash>`.
// Inside a VS Code webview the resolved absolute URL (`/assets/codicon.ttf`)
// falls outside localResourceRoots, so it gets a 403 and every glyph renders as
// a tofu box. Inline the font as a data URI instead — no path, no permission
// issue. Later @font-face with the same family wins over the packaged one.
const codiconFontFace = document.createElement("style");
codiconFontFace.textContent = `@font-face { font-family: "codicon"; font-display: block; src: url("${codiconFontUrl}") format("truetype"); }`;
document.head.appendChild(codiconFontFace);
import { persistor, store } from "./redux/store";
import { bootPerf } from "./util/bootPerf";

bootPerf("GUI: module evaluated (bundle parsed)");

(async () => {
  const container = document.getElementById("root") as HTMLElement;

  // Create React root
  const root = ReactDOM.createRoot(container);
  bootPerf("GUI: React root created");

  root.render(
    <React.StrictMode>
      <Provider store={store}>
        <PersistGate loading={null} persistor={persistor}>
          <App />
        </PersistGate>
      </Provider>
    </React.StrictMode>,
  );
  bootPerf("GUI: root.render called");

  // Flush pending persistence when the webview is hidden/closed. Even with
  // throttle:0 this guards against a write scheduled in the same tick as the
  // close; `flush()` forces redux-persist to commit synchronously so the next
  // open restores the exact session the user was on.
  const flushPersist = () => {
    if (persistor.getState().bootstrapped) void persistor.flush();
  };
  window.addEventListener("pagehide", flushPersist);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPersist();
  });

  // PersistGate rehydration is often the slowest boot step (parsing the full
  // persisted sessions history from localStorage). Mark when it unblocks.
  const unsub = persistor.subscribe(() => {
    const bootstrapped = persistor.getState().bootstrapped;
    if (bootstrapped) {
      bootPerf("GUI: redux-persist rehydration complete");
      unsub();
    }
  });
})();
