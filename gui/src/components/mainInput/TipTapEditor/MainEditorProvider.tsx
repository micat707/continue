import { selectActiveSession } from "../../../redux/slices/sessionSlice";
import { Editor } from "@tiptap/react";
import { InputModifiers } from "core";
import React, {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { setMainEditorContentTrigger } from "../../../redux/slices/sessionSlice";
import {
  getMainInputDraft,
  setMainInputDraft,
} from "../../../util/mainInputDraftStore";
import { useMainEditorWebviewListeners } from "./useMainEditorWebviewListeners";

/**
 * Context for accessing the main editor instance
 */
interface MainEditorContextType {
  /** The current main editor instance */
  mainEditor: Editor | null;
  /** Set the current main editor instance */
  setMainEditor: (editor: Editor | null) => void;
  /** The current input ID */
  inputId: string | null;
  /** Set the current input ID */
  setInputId: (id: string) => void;
  /** Reference to the execute content function */
  onEnterRef: React.MutableRefObject<(modifiers: InputModifiers) => void>;
}

const initialState: MainEditorContextType = {
  mainEditor: null,
  setMainEditor: () => {},
  inputId: null,
  setInputId: () => {},
  onEnterRef: { current: () => {} },
};

const MainEditorContext = createContext<MainEditorContextType>(initialState);

/**
 * Provider component that maintains a reference to the main editor
 */
export const MainEditorProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const dispatch = useAppDispatch();
  const [mainEditor, setMainEditorInternal] = useState<Editor | null>(
    initialState.mainEditor,
  );
  const [inputId, setInputId] = useState<string | null>(initialState.inputId);
  const onEnterRef = useRef<(modifiers: InputModifiers) => void>(() => {});
  const editorFocusedRef = useRef<boolean>(false);
  const historyLength = useAppSelector(
    (store) => selectActiveSession(store).history.length,
  );
  const activeSessionId = useAppSelector(
    (store) => store.session.activeSessionId,
  );

  // Save the live editor document into the ACTIVE session's draft. Guard with
  // a flag so the programmatic setContent done on tab switch (below) is not
  // written back into the wrong session.
  const restoringRef = useRef(false);
  useEffect(() => {
    if (!mainEditor) return;
    const onUpdate = () => {
      if (restoringRef.current) return;
      setMainInputDraft(activeSessionId, mainEditor.getJSON());
    };
    mainEditor.on("update", onUpdate);
    return () => {
      mainEditor.off("update", onUpdate);
    };
  }, [mainEditor, activeSessionId]);

  // On tab switch, restore the target session's draft into the one global
  // editor instance; an empty draft means clear (no leak from the old tab).
  useEffect(() => {
    if (!mainEditor) return;
    const draft = getMainInputDraft(activeSessionId);
    restoringRef.current = true;
    try {
      mainEditor.commands.setContent(draft ?? { type: "doc", content: [] });
    } finally {
      restoringRef.current = false;
    }
  }, [mainEditor, activeSessionId]);

  // Listen for changes to mainEditorContentTrigger in Redux
  const mainEditorContentTrigger = useAppSelector(
    (store) => selectActiveSession(store).mainEditorContentTrigger,
  );

  useEffect(() => {
    if (mainEditor && mainEditorContentTrigger) {
      queueMicrotask(() => {
        mainEditor.commands.setContent(mainEditorContentTrigger);
      });
      // Clear the trigger after using it
      dispatch(setMainEditorContentTrigger(undefined));
    }
  }, [mainEditor, mainEditorContentTrigger, dispatch]);

  // Update focused ref when editor focus state changes
  useEffect(() => {
    if (mainEditor) {
      const updateFocus = () => {
        editorFocusedRef.current = mainEditor.isFocused || false;
      };

      mainEditor.on("focus", updateFocus);
      mainEditor.on("blur", updateFocus);

      return () => {
        mainEditor.off("focus", updateFocus);
        mainEditor.off("blur", updateFocus);
      };
    }
  }, [mainEditor]);

  // Set up main editor webview listeners when we have a valid editor and input ID
  useMainEditorWebviewListeners({
    editor: mainEditor,
    onEnterRef,
    dispatch,
    historyLength,
    inputId: inputId || "",
    editorFocusedRef,
  });

  const setMainEditor = (newEditor: Editor | null) => {
    setMainEditorInternal(newEditor);
  };

  const value: MainEditorContextType = {
    mainEditor,
    setMainEditor,
    inputId,
    setInputId,
    onEnterRef,
  };

  return (
    <MainEditorContext.Provider value={value}>
      {children}
    </MainEditorContext.Provider>
  );
};

/**
 * Hook to access the main editor context
 */
export const useMainEditor = (): MainEditorContextType =>
  useContext(MainEditorContext);
