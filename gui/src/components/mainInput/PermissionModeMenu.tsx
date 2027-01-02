import { useContext, useEffect, useState } from "react";
import { IdeMessengerContext } from "../../context/IdeMessenger";

export type PermissionMode = "supervised" | "autopilot";

const STORAGE_KEY = "kiro_permission_mode";

// Kiro bundle (mermaid-*.js `Vke`): tooltip verbatim for the 2-level
// `Autopilot` switch. Off = Supervised (ask for approval), On = Autopilot
// (apply file changes automatically; commands still follow permission rules).
const TOOLTIP = {
  on: "Autopilot ON: Kiro will make changes on your behalf.",
  off: "Autopilot OFF: Kiro will ask for approval for making changes.",
};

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
 * Kiro autonomy control (chat input bottom row). Kiro's `resolveControlKind`
 * renders a toggle when `autonomyLevels.length === 2` (our case: Supervised /
 * Autopilot) and a dropdown only when >= 3 levels. Reproduces Kiro's live
 * `<div class="kiro-toggle-switch">` DOM, tooltip and CSS (9223).
 *
 * Persists to localStorage and notifies the backend via `setPermissionMode`
 * on mount and on every switch, so the mode applies without a reload.
 */
export function PermissionModeMenu() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [mode, setMode] = useState<PermissionMode>(loadMode);

  useEffect(() => {
    void ideMessenger
      .request("setPermissionMode", { mode: loadMode() })
      .catch(() => {});
  }, [ideMessenger]);

  function select(next: PermissionMode) {
    setMode(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode — session-only */
    }
    void ideMessenger.request("setPermissionMode", { mode: next }).catch(() => {
      /* backend will fall back to supervised until next switch */
    });
  }

  const on = mode === "autopilot";

  return (
    <div className="kiro-toggle-switch shrink-0">
      <label
        htmlFor="autopilot-toggle"
        title={on ? TOOLTIP.on : TOOLTIP.off}
        data-tooltip-content={on ? TOOLTIP.on : TOOLTIP.off}
        data-tooltip-place="top-end"
      >
        Autopilot
      </label>
      <input
        id="autopilot-toggle"
        role="switch"
        type="checkbox"
        checked={on}
        data-testid="permission-mode-trigger"
        aria-label="Autopilot"
        aria-checked={on}
        onChange={(e) => select(e.target.checked ? "autopilot" : "supervised")}
      />
    </div>
  );
}
