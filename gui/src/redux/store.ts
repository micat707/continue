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
    // Multi-session store: persist only serializable, authoritative fields.
    // `sessions` histories keep the live view intact across webview reloads;
    // AbortControllers are stripped by `sessionAborterTransform` below.
    "sessions",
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

const migrations: MigrationManifest = {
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
  version: 2,
  key: workspacePersistKey,
  storage,
  transforms: [...saveSubsetFilters, sessionAborterTransform as any],
  stateReconciler: autoMergeLevel2,
  migrate: createMigrate(migrations, { debug: false }),
  // redux-persist defaults throttle to 0: after EVERY dispatch it synchronously
  // JSON.stringifies all persisted state (here: every session's full history)
  // and calls localStorage.setItem in the same tick. A tab switch dispatches
  // 4-5 actions in a row (setActiveTab / activateSession / handleSessionChange /
  // saveCurrentSession / hydrateSession), so that full serialization used to
  // run 4-5 times inside the click — the UI froze for seconds on long chats.
  // Throttling coalesces the burst into a single write within 1s.
  throttle: 1000,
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
