import { useContext, useEffect, useRef, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";

export type PermissionMode = "supervised" | "autopilot";

const MODES: {
  value: PermissionMode;
  name: string;
  description: string;
}[] = [
  {
    value: "supervised",
    name: "Supervised",
    description: "Review each file edit before it is applied",
  },
  {
    value: "autopilot",
    name: "Accept file changes",
    description:
      "Apply file edits automatically; commands still follow permission rules",
  },
];

const STORAGE_KEY = "kiro_permission_mode";

function loadMode(): PermissionMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "autopilot"
      ? "autopilot"
      : "supervised";
  } catch {
    return "supervised";
  }
}

/**
 * Kiro permission mode menu (chat input bottom row). Official docs
 * (kiro.dev/docs/chat/autopilot): three modes — Supervised / Accept file
 * changes (legacy Autopilot switch) / Approve for me (LLM trust classifier,
 * NOT implemented yet). We ship the first two; "Approve for me" is omitted
 * rather than faked.
 *
 * Popup DOM reuses Kiro's own classes (chat-input-popup-menu /
 * chat-input-popup-option, style.css verbatim). The mode applies from the
 * next action onward and persists across sessions (localStorage); the
 * backend is notified immediately via `setPermissionMode` so it takes
 * effect without a reload.
 */
export function PermissionModeMenu() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [mode, setMode] = useState<PermissionMode>(loadMode);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Sync the persisted mode to the extension host on mount (e.g. after a
  // window reload), so the backend never silently reverts to supervised while
  // the menu still shows the saved choice.
  useEffect(() => {
    void ideMessenger
      .request("setPermissionMode", { mode: loadMode() })
      .catch(() => {});
  }, [ideMessenger]);

  // Close on outside click / Escape (native light-dismiss).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function select(next: PermissionMode) {
    setMode(next);
    setOpen(false);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode — session-only */
    }
    void ideMessenger.request("setPermissionMode", { mode: next }).catch(() => {
      /* backend will fall back to supervised until next switch */
    });
  }

  const current = MODES.find((m) => m.value === mode) ?? MODES[0];

  return (
    <div className="kiro-permission-mode" ref={rootRef}>
      <button
        type="button"
        className="kiro-permission-mode-trigger"
        data-testid="permission-mode-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Permission mode"
        onClick={() => setOpen((v) => !v)}
      >
        <i
          className={
            mode === "autopilot"
              ? "codicon codicon-play-circle"
              : "codicon codicon-eye"
          }
          aria-hidden="true"
        />
        <span>{current.name}</span>
      </button>
      {open && (
        <div
          className="chat-input-popup-menu kiro-permission-mode-popup"
          role="menu"
        >
          {MODES.map((m) => (
            <div
              key={m.value}
              role="menuitem"
              tabIndex={0}
              className="chat-input-popup-option kiro-permission-mode-option"
              data-active={m.value === mode}
              onClick={() => select(m.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") select(m.value);
              }}
            >
              <div className="kiro-permission-mode-option-main">
                <span className="kiro-permission-mode-option-name">
                  {m.name}
                </span>
                <span className="kiro-permission-mode-option-description">
                  {m.description}
                </span>
              </div>
              {m.value === mode && (
                <i
                  className="codicon codicon-check kiro-permission-mode-option-check"
                  aria-hidden="true"
                />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
