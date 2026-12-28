import {
  combineReducers,
  configureStore,
  ThunkDispatch,
  UnknownAction,
} from "@reduxjs/toolkit";
import { createLogger } from "redux-logger";
import {
  createMigrate,
  MigrationManifest,
  persistReducer,
  persistStore,
} from "redux-persist";
import { createFilter } from "redux-persist-transform-filter";
import autoMergeLevel2 from "redux-persist/lib/stateReconciler/autoMergeLevel2";
import storage from "redux-persist/lib/storage";
import { IdeMessenger, IIdeMessenger } from "../context/IdeMessenger";
import artifactsReducer from "./slices/artifactsSlice";
import configReducer from "./slices/configSlice";
import editModeStateReducer from "./slices/editState";
import indexingReducer from "./slices/indexingSlice";
import { profilesReducer } from "./slices/profilesSlice";
import sessionReducer, { createSessionData } from "./slices/sessionSlice";
import { NEW_SESSION_TITLE } from "core/util/constants";
import tabsReducer from "./slices/tabsSlice";
import uiReducer from "./slices/uiSlice";

const rootReducer = combineReducers({
  session: sessionReducer,
  ui: uiReducer,
  editModeState: editModeStateReducer,
  config: configReducer,
  indexing: indexingReducer,
  tabs: tabsReducer,
  profiles: profilesReducer,
  artifacts: artifactsReducer,
});

const saveSubsetFilters = [
  createFilter("session", [
    // Hybrid approach (Kiro-style persistence + Continue's in-memory warmth):
    // Persist ONLY UI reference state. Conversation bodies live on disk and are
    // reloaded via `history/load` + `preloadSessions` on startup. Never cache
    // the full `sessions` histories here, otherwise deleting a session on disk
    // gets "resurrected" by a stale localStorage copy, and localStorage can
    // blow past its 5-10MB quota with many sessions.
    "activeSessionId",
    "lastSessionId",
  ]),
  createFilter("editModeState", [
    "returnToMode",
    "lastNonEditSessionWasEmpty",
    "codeToEdit",
  ]),
  createFilter("config", []),
  createFilter("ui", [
    "toolSettings",
    "toolGroupSettings",
    "ruleSettings",
    "reasoningSettings",
  ]),
  createFilter("indexing", []),
  createFilter("tabs", ["tabs"]),
  createFilter("profiles", ["preferencesByProfileId", "selectedProfileId"]),
];

/**
 * AbortControllers are class instances that survive JSON round-trips as `{}`.
 * Strip them to storage and rebuild fresh ones on rehydrate so a restored chat
 * can still be stopped.
 */
const sessionAborterTransform = {
  in: (state: any) => {
    if (!state?.session?.sessions) return state;
    const sessions: Record<string, any> = {};
    for (const [id, data] of Object.entries(state.session.sessions) as any) {
      const { streamAborter, streamAborters, ...rest } = data as any;
      sessions[id] = rest;
    }
    return { ...state, session: { ...state.session, sessions } };
  },
  out: (state: any) => {
    if (!state?.session?.sessions) return state;
    const sessions: Record<string, any> = {};
    for (const [id, data] of Object.entries(state.session.sessions) as any) {
      sessions[id] = {
        ...(data as any),
        streamAborter: new AbortController(),
        streamAborters: {},
      };
    }
    return { ...state, session: { ...state.session, sessions } };
  },
};

export const migrations: MigrationManifest = {
  // v3: stop persisting full conversation bodies in localStorage. Only UI
  // reference state (active/last session ids) survives; histories are reloaded
  // from disk on startup. Drop the stale cached `sessions` so a session deleted
  // on disk cannot be resurrected by the old cache.
  "3": (state) => {
    const old = state as any;
    const session = old?.session ?? {};
    return {
      ...old,
      session: {
        activeSessionId: session.activeSessionId ?? "",
        lastSessionId: session.lastSessionId,
      },
    };
  },
  // v2: state.session changed from a flat session object to a multi-session
  // store ({ sessions, activeSessionId, ... }). Old persisted flat fields are
  // incompatible; drop them and let initialState/loadLastSession rebuild.
  "2": (state) => {
    const old = state as any;
    const prevSession = old?.session ?? {};
    const id: string = prevSession.id || "";
    const activeId = id || "migrated-session";
    return {
      ...old,
      session: {
        sessions: {
          [activeId]: {
            ...createSessionData(activeId),
            title: prevSession.title ?? NEW_SESSION_TITLE,
            history: prevSession.history ?? [],
            mode: prevSession.mode ?? "agent",
            lastSessionId: prevSession.lastSessionId,
          },
        },
        activeSessionId: activeId,
        lastSessionId: prevSession.lastSessionId,
        isSessionMetadataLoading: false,
        allSessionMetadata: [],
      },
    };
  },
  "0": (state) => {
    const oldState = state as any;

    return {
      config: {
        defaultModelTitle: oldState?.state?.defaultModelTitle ?? undefined,
      },
      session: {
        id: oldState?.state?.sessionId ?? "",
      },
      tabs: {
        tabs: [
          {
            id:
              Date.now().toString(36) + Math.random().toString(36).substring(2),
            title: "Chat 1",
            isActive: true,
          },
        ],
      },
      _persist: oldState?._persist,
    };
  },
};

/**
 * Kiro keeps session panels in VS Code `workspaceState` (per-workspace). Webview
 * localStorage is shared across workspaces, so use a workspace-scoped redux-
 * persist key to prevent one workspace restoring another's sessions/tabs.
 * `window.workspacePaths` is injected synchronously in the webview HTML before
 * this bundle runs (see ContinueGUIWebviewViewProvider), so it is available at
 * module load time.
 */
function hashString(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  }
  return h.toString(36);
}

export function getWorkspacePersistKey(): string {
  const paths = ((window as any).workspacePaths ?? []) as string[];
  const id = [...paths].sort().join("|");
  return id ? `root_ws_${hashString(id)}` : "root_ws_none";
}

export const workspacePersistKey = getWorkspacePersistKey();

// One-time migration: seed this workspace's key from the legacy global
// `persist:root` so existing chats/tabs are not lost on the first run after
// this change. Each workspace gets its own copy and then evolves independently.
try {
  const legacyKey = "persist:root";
  const scopedKey = `persist:${workspacePersistKey}`;
  const legacy = localStorage.getItem(legacyKey);
  if (legacy && !localStorage.getItem(scopedKey)) {
    localStorage.setItem(scopedKey, legacy);
  }
} catch {
  // localStorage may be unavailable in some webview contexts; ignore.
}

const persistConfig = {
  version: 3,
  key: workspacePersistKey,
  storage,
  transforms: [...saveSubsetFilters, sessionAborterTransform as any],
  stateReconciler: autoMergeLevel2,
  migrate: createMigrate(migrations, { debug: false }),
  // v3 persists ONLY UI references (activeSessionId / lastSessionId, tabs,
  // preferences) — no conversation bodies — so a full serialization is tiny.
  // Keep throttle at 0 so every state change is written synchronously: with a
  // 1s throttle, switching sessions and closing the webview within that window
  // lost the new activeSessionId, so reopening restored the previous session.
  // The old freeze came from serializing every session's full history, which
  // is no longer persisted.
  throttle: 0,
};

const persistedReducer = persistReducer<ReturnType<typeof rootReducer>>(
  persistConfig,
  rootReducer,
);

/** Messenger used by the module-level `store` singleton (for policy sync). */
let defaultMessenger: IIdeMessenger | undefined;

export function setupStore(options: { ideMessenger?: IIdeMessenger }) {
  const ideMessenger = options.ideMessenger ?? new IdeMessenger();
  if (!defaultMessenger) defaultMessenger = ideMessenger;

  const logger = createLogger({
    // Customize logger options if needed
    collapsed: true, // Collapse console groups by default
    timestamp: false, // Remove timestamps from log
    diff: true, // Show diff between states
  });

  return configureStore({
    // persistedReducer causes type errors with async thunks
    reducer: persistedReducer as unknown as typeof rootReducer,
    // reducer: rootReducer,
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        // Dev-only RTK middleware deep-walks the ENTIRE state on every dispatch.
        // With all sessions' full history resident (Kiro-style preload), that is
        // tens of thousands of nodes — each dispatch paid ~50ms in
        // ImmutableStateInvariantMiddleware (see [tabPerf] logs). It is a
        // development guard only; disabling it is the single biggest tab-switch
        // win and matches how the production build behaves anyway.
        immutableCheck: false,
        thunk: {
          extraArgument: {
            ideMessenger,
          },
        },
      }),
    // This can be uncommented to get detailed Redux logs
    // .concat(logger),
  });
}

export type ThunkExtrasType = { ideMessenger: IIdeMessenger };

export type ThunkApiType = {
  state: RootState;
  extra: ThunkExtrasType;
};

export type AppThunkDispatch = ThunkDispatch<
  RootState,
  ThunkExtrasType,
  UnknownAction
>;

export const store = setupStore({});

export type RootState = ReturnType<typeof rootReducer>;

export type AppDispatch = typeof store.dispatch;

export const persistor = persistStore(store);

/**
 * Mirror GUI tool policies to the IDE so DeepAgent's HITL uses the same
 * decisions the user set on the Tools page. Subscribing here (rather than in
 * each reducer/UI handler) also covers localStorage rehydration and group
 * toggles. Fire-and-forget + debounce: policy changes are infrequent and the
 * IDE only needs the latest snapshot.
 */
let lastSyncedToolSettings = "";
let syncTimer: ReturnType<typeof setTimeout> | undefined;
store.subscribe(() => {
  const settings = store.getState().ui.toolSettings;
  const snapshot = JSON.stringify(settings);
  if (snapshot === lastSyncedToolSettings) return;
  lastSyncedToolSettings = snapshot;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    defaultMessenger?.post("deepAgent/syncToolSettings", {
      toolSettings: settings,
    });
  }, 200);
});
