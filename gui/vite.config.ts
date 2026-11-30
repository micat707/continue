import react from "@vitejs/plugin-react";
import ReactCompiler from "babel-plugin-react-compiler";
import { resolve } from "path";
import tailwindcss from "tailwindcss";
import { defineConfig } from "vitest/config";

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react({
      // Full `all` mode crashes at startup with "Invalid hook call" under
      // Vite dev + React Compiler: `react/compiler-runtime` reads a different
      // ReactSharedInternals object than react-dom sets H on. Confirmed on
      // BOTH build chains (Vite 6/plugin-react 4 and Vite 7/plugin-react 5,
      // React 19.3.1 and 19.2.4). Kiro ships a production bundle (single
      // Rollup chunk) so it never hits this dev-mode prebuild split.
      // Annotation mode keeps the compiler available without breaking startup.
      babel: {
        plugins: [[ReactCompiler, { compilationMode: "annotation" }]],
      },
    }),
    tailwindcss(),
  ],
  build: {
    sourcemap: true,

    // Change the output .js filename to not include a hash
    rollupOptions: {
      input: {
        index: resolve(__dirname, "index.html"),
        indexConsole: resolve(__dirname, "indexConsole.html"),
      },
      output: {
        entryFileNames: `assets/[name].js`,
        chunkFileNames: `assets/[name].js`,
        assetFileNames: `assets/[name].[ext]`,
      },
    },
  },
  server: {
    // Bind IPv4 as well: on Windows, `localhost` resolves to both ::1 and
    // 127.0.0.1, but Electron/Chromium may pick IPv4. Vite's default (`::1`
    // only) then yields net::ERR_FAILED in the VS Code webview.
    host: "127.0.0.1",
    cors: {
      origin: "*",
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
      allowedHeaders: ["*", "Content-Type", "Authorization"],
      credentials: true,
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: "./src/util/test/setupTests.ts",
    onConsoleLog(log, type) {
      if (type === "stderr") {
        if (
          [
            "contentEditable",
            "An update to Chat inside a test was not wrapped in act",
            "An update to TipTapEditor inside a test was not wrapped in act",
            "An update to ThinkingIndicator inside a test was not wrapped in act",
            "The current testing environment is not configured to support act",
            "target.getClientRects is not a function",
            "prosemirror",
          ].some((text) => log.includes(text))
        ) {
          return false;
        }
      }
      return true;
    },
    onUnhandledRejection(err) {
      // Suppress ProseMirror DOM errors in test environment
      if (
        err.message?.includes("getClientRects") ||
        err.message?.includes("prosemirror")
      ) {
        return false;
      }
      return true;
    },
  },
});
