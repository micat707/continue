import { selectActiveSession } from "../redux/slices/sessionSlice";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { IdeMessengerContext } from "../context/IdeMessenger";

import { FromCoreProtocol } from "core/protocol";
import { useAppDispatch, useAppSelector } from "../redux/hooks";
import { setConfigLoading, setConfigResult } from "../redux/slices/configSlice";
import {
  addArtifact,
  clearArtifacts,
  setArtifacts,
} from "../redux/slices/artifactsSlice";
import { setLastNonEditSessionEmpty } from "../redux/slices/editState";
import { updateIndexingStatus } from "../redux/slices/indexingSlice";
import {
  initializeProfilePreferences,
  setProfiles,
  setSelectedProfile,
} from "../redux/slices/profilesSlice";
import {
  addContextItemsAtIndex,
  newSession,
  setHasReasoningEnabled,
  setIsSessionMetadataLoading,
  setMode,
  setSessionLoading,
} from "../redux/slices/sessionSlice";
import { setTTSActive } from "../redux/slices/uiSlice";

import { modelSupportsReasoning } from "core/llm/autodetect";
import { cancelStream } from "../redux/thunks/cancelStream";
import { handleApplyStateUpdate } from "../redux/thunks/handleApplyStateUpdate";
import {
  loadSession,
  preloadSessions,
  refreshSessionMetadata,
} from "../redux/thunks/session";
import { bootPerf } from "../util/bootPerf";
import { updateFileSymbolsFromHistory } from "../redux/thunks/updateFileSymbols";
import {
  setDocumentStylesFromLocalStorage,
  setDocumentStylesFromTheme,
} from "../styles/theme";
import { isJetBrains } from "../util";
import { setLocalStorage } from "../util/localStorage";
import { migrateLocalStorage } from "../util/migrateLocalStorage";
import { useWebviewListener } from "./useWebviewListener";

function ParallelListeners() {
  const dispatch = useAppDispatch();
  const ideMessenger = useContext(IdeMessengerContext);
  const history = useAppSelector((store) => selectActiveSession(store).history);
  const isInEdit = useAppSelector(
    (store) => selectActiveSession(store).isInEdit,
  );
  const selectedProfileId = useAppSelector(
    (store) => store.profiles.selectedProfileId,
  );
  const reasoningSettings = useAppSelector(
    (store) => store.ui.reasoningSettings,
  );
  const hasDoneInitialConfigLoad = useRef(false);
  const initialLoadStartedRef = useRef(false);
  const initialLoadInFlightRef = useRef(false);

  // Load symbols for chat on any session change
  const sessionId = useAppSelector((state) => selectActiveSession(state).id);
  const lastSessionId = useAppSelector(
    (store) => selectActiveSession(store).lastSessionId,
  );
  const [initialSessionId] = useState(sessionId || lastSessionId);

  const handleConfigUpdate = useCallback(
    async (isInitial: boolean, result: FromCoreProtocol["configUpdate"][0]) => {
      const { result: configResult, profileId, profiles } = result;
      if (isInitial && hasDoneInitialConfigLoad.current) {
        return;
      }
      if (configResult.configLoadInterrupted || !configResult.config) {
        return;
      }
      hasDoneInitialConfigLoad.current = true;
      dispatch(setProfiles(profiles));
      dispatch(setSelectedProfile(profileId));
      dispatch(setConfigResult(configResult));

      const isNewProfileId = profileId && profileId !== selectedProfileId;

      if (isNewProfileId) {
        dispatch(
          initializeProfilePreferences({
            defaultSlashCommands: [],
            profileId,
          }),
        );
      }

      // Perform any actions needed with the config
      if (configResult.config?.ui?.fontSize) {
        setLocalStorage("fontSize", configResult.config.ui.fontSize);
        document.body.style.fontSize = `${configResult.config.ui.fontSize}px`;
      }

      const chatModel = configResult.config?.selectedModelByRole.chat;
      const supportsReasoning = modelSupportsReasoning(chatModel);
      const isReasoningDisabled =
        chatModel?.completionOptions?.reasoning === false;
      const wasReasoningPreviouslyEnabled = chatModel?.title
        ? reasoningSettings[chatModel.title] !== false
        : true;
      dispatch(
        setHasReasoningEnabled(
          supportsReasoning &&
            !isReasoningDisabled &&
            wasReasoningPreviouslyEnabled,
        ),
      );
    },
    [dispatch, hasDoneInitialConfigLoad, selectedProfileId, reasoningSettings],
  );

  // Load config from the IDE
  useEffect(() => {
    async function initialLoadConfig(force = false) {
      // React StrictMode runs effects twice in dev. Without this guard the
      // config IPC and the initial loadSession are dispatched twice, which
      // makes the first session render jump. The 2s retry below is still
      // allowed to force a new attempt if the first one failed.
      if (initialLoadInFlightRef.current) return;
      if (initialLoadStartedRef.current && !force) return;
      initialLoadStartedRef.current = true;
      initialLoadInFlightRef.current = true;

      try {
        bootPerf("GUI: initialLoadConfig request START");
        // Gate the chat UI from the FIRST frame of startup restore. The
        // persisted active session's body is not in memory yet, so without
        // this the chat briefly renders the empty "Let's build" view (or a
        // stale empty session slot) before the disk body arrives — the
        // "flash blank then jump back" jitter. Keep the loading placeholder
        // up until loadSession below hydrates the real body.
        if (initialSessionId) {
          dispatch(setSessionLoading(initialSessionId));
        }
        dispatch(setIsSessionMetadataLoading(true));
        dispatch(setConfigLoading(true));
        const result = await ideMessenger.request(
          "config/getSerializedProfileInfo",
          undefined,
        );
        bootPerf(
          `GUI: config/getSerializedProfileInfo returned (${result.status})`,
        );
        if (result.status === "success") {
          await handleConfigUpdate(true, result.content);
          bootPerf("GUI: handleConfigUpdate done");
        }
        dispatch(setConfigLoading(false));
        if (initialSessionId) {
          await dispatch(
            loadSession({
              sessionId: initialSessionId,
              saveCurrentSession: false,
              // Startup restore: the active id came from localStorage but its
              // body is not in memory yet. `hydrateOnly` skips the
              // `alreadyActive` short-circuit so the disk read actually happens
              // instead of being deferred to the metadata-preload polling.
              hydrateOnly: true,
            }),
          );
          bootPerf("GUI: initial loadSession done");
        }
      } finally {
        // The loading gate is released purely by events:
        //   - useAutoScroll's settle event (body height stopped growing), for
        //     both populated and empty sessions;
        //   - loadSession's catch, if the disk read fails.
        // Do NOT release it on a timer here: loadSession resolving (t≈3.0s)
        // happens while the body is still rendering (823→1448→1504), so any
        // release from this finally drops the mask ~500ms too early and the
        // user sees the layout jump. No fixed-time fallback is needed — the
        // settle effect mounts with Chat in every case, so the event always
        // arrives.
        initialLoadInFlightRef.current = false;
      }
    }
    void initialLoadConfig();
    const interval = setInterval(() => {
      if (hasDoneInitialConfigLoad.current) {
        // Init to run on initial config load
        ideMessenger.post("docs/initStatuses", undefined);
        void dispatch(updateFileSymbolsFromHistory());
        void dispatch(refreshSessionMetadata({}));

        // This triggers sending pending status to the GUI for relevant docs indexes
        clearInterval(interval);
      } else {
        void initialLoadConfig(true);
      }
    }, 2_000);

    return () => clearInterval(interval);
  }, [hasDoneInitialConfigLoad, ideMessenger, initialSessionId]);

  useWebviewListener(
    "configUpdate",
    async (update) => {
      if (!update) {
        return;
      }
      await handleConfigUpdate(false, update);
    },
    [handleConfigUpdate],
  );

  useEffect(() => {
    if (sessionId) {
      void dispatch(updateFileSymbolsFromHistory());
    }
  }, [sessionId]);

  // Kiro-style "all sessions resident in memory": once the session list is
  // known, warm every session's history in the background. After this, a tab
  // switch is a pure state change — no `history/load` IPC on the click path.
  const allSessionMetadata = useAppSelector(
    (state) => state.session.allSessionMetadata,
  );
  const hasPreloaded = useRef(false);
  useEffect(() => {
    if (hasPreloaded.current || allSessionMetadata.length === 0) return;
    hasPreloaded.current = true;
    const ids = Array.from(new Set(allSessionMetadata.map((m) => m.sessionId)));
    void dispatch(preloadSessions(ids));
  }, [allSessionMetadata, dispatch]);

  // ON LOAD
  useEffect(() => {
    // Override persisted state
    void dispatch(cancelStream());

    const jetbrains = isJetBrains();
    setDocumentStylesFromLocalStorage(jetbrains);

    if (jetbrains) {
      // Save theme colors to local storage for immediate loading in JetBrains
      void ideMessenger
        .request("jetbrains/getColors", undefined)
        .then((result) => {
          if (result.status === "success") {
            setDocumentStylesFromTheme(result.content);
          }
        });

      // Tell JetBrains the webview is ready
      void ideMessenger
        .request("jetbrains/onLoad", undefined)
        .then((result) => {
          if (result.status === "error") {
            return;
          }

          const msg = result.content;
          (window as any).windowId = msg.windowId;
          (window as any).serverUrl = msg.serverUrl;
          (window as any).workspacePaths = msg.workspacePaths;
          (window as any).vscMachineId = msg.vscMachineId;
          (window as any).vscMediaUrl = msg.vscMediaUrl;
        });
    }
  }, []);

  useWebviewListener(
    "jetbrains/setColors",
    async (data) => {
      setDocumentStylesFromTheme(data);
    },
    [],
  );

  // IDE event listeners
  useWebviewListener(
    "getWebviewHistoryLength",
    async () => {
      return history.length;
    },
    [history],
  );

  useWebviewListener(
    "getCurrentSessionId",
    async () => {
      return sessionId;
    },
    [sessionId],
  );

  useWebviewListener("setInactive", async () => {
    void dispatch(cancelStream());
  });

  useWebviewListener("setTTSActive", async (status) => {
    dispatch(setTTSActive(status));
  });

  useWebviewListener("addContextItem", async (data) => {
    dispatch(
      addContextItemsAtIndex({
        index: data.historyIndex,
        contextItems: [data.item],
      }),
    );
  });

  // Kiro-aligned artifacts (useArtifactsSync): the store is scoped to the
  // active session. A push that arrived while listArtifacts was in flight wins
  // over the stale list response.
  const artifactPushReceivedRef = useRef(false);

  // Legacy single-item push (only the no-store fallback path sends it); ignore
  // anything not belonging to the active session.
  useWebviewListener(
    "artifactPush",
    async (data) => {
      if (data.sessionId === sessionId) {
        artifactPushReceivedRef.current = true;
        dispatch(addArtifact(data));
      }
    },
    [sessionId],
  );

  // Disk-backed store: full replace for the active session after create /
  // dismiss / watcher change. Events are session-scoped, so ignore others.
  useWebviewListener(
    "artifactPushBulk",
    async (data) => {
      if (data.sessionId === sessionId) {
        artifactPushReceivedRef.current = true;
        dispatch(setArtifacts(data.artifacts));
      }
    },
    [sessionId],
  );

  // Session switch / webview reload: drop the previous session's cached list
  // (Kiro's removeSessionArtifacts on cleanup) and rehydrate from the disk
  // store via listArtifacts. If a push lands first, keep the push.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    artifactPushReceivedRef.current = false;
    dispatch(clearArtifacts());
    void ideMessenger
      .request("artifactList", { sessionId })
      .then((res) => {
        if (
          !cancelled &&
          !artifactPushReceivedRef.current &&
          res.status === "success" &&
          Array.isArray(res.content)
        ) {
          dispatch(setArtifacts(res.content));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      dispatch(clearArtifacts());
    };
  }, [sessionId, ideMessenger, dispatch]);

  useWebviewListener("indexing/statusUpdate", async (data) => {
    dispatch(updateIndexingStatus(data));
  });

  useWebviewListener(
    "updateApplyState",
    async (state) => {
      void dispatch(handleApplyStateUpdate(state));
    },
    [],
  );

  useEffect(() => {
    if (!isInEdit) {
      dispatch(setLastNonEditSessionEmpty(history.length === 0));
    }
  }, [isInEdit, history]);

  useEffect(() => {
    migrateLocalStorage(dispatch);
  }, []);

  return <></>;
}

export default ParallelListeners;
