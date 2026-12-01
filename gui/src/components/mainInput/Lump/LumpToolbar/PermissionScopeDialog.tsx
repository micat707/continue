import { useState } from "react";

export type PermissionScope = "session" | "workspace" | "user";
export type PathPattern = "full" | "parent" | "all";

export interface PermissionChoice {
  pattern: PathPattern;
  scope: PermissionScope;
  trustedDir: string;
}

export interface PermissionScopeRequest {
  toolName: string;
  /** Original virtual path — used for trustedDir / permission memory. */
  path: string;
  /** Real absolute path — display only, so the user sees the actual file. */
  displayPath?: string;
  onConfirm: (choice: PermissionChoice) => void;
  onCancel: () => void;
}

interface PathOption {
  value: PathPattern;
  label: string;
  trustedDir: string;
}

/** Kiro shows display titles in the approval header, not raw tool ids. */
function toKiroTitle(name: string): string {
  const aliases: Record<string, string> = {
    list_directory: "List Directory",
    read_file: "Read File",
    read_files: "Read Files",
    file_search: "File Search",
    glob: "File Search",
    grep_search: "Grep Search",
    grep: "Grep Search",
    fs_write: "Write File",
    fs_append: "Append to File",
    str_replace: "Replace in File",
    delete_file: "Delete File",
  };
  return (
    aliases[name] ??
    name
      .split("_")
      .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
      .join(" ")
  );
}

/**
 * Kiro-style permission panel for a single file-access approval. It replaces
 * the plain Approve/Reject card for single path actions. Path / Apply-to are
 * always visible; "Always Allow" applies the selected path pattern and scope.
 * Apply-to defaults to "This session", so the first approval remembers the
 * choice for the rest of the session.
 * DOM reference: kiro_ref/dom_auth.html `.session-view-input`.
 */
function pathOptionsFor(rawPath: string): PathOption[] {
  const replaced = (rawPath || ".").replace(/\\/g, "/");
  // A root path ("/" or "C:/") is meaningful — don't strip its trailing
  // slash into an empty string, which made the "full path" option render blank.
  const isRoot = /^[A-Za-z]?:\/?$/.test(replaced) || replaced === "/";
  const normalized = isRoot ? replaced : replaced.replace(/\/+$/, "") || "/";
  const idx = normalized.lastIndexOf("/");
  const parent = idx > 0 ? normalized.slice(0, idx) : "";
  const parentPattern = parent ? `${parent}/**` : "**";

  return [
    { value: "full", label: normalized, trustedDir: normalized },
    { value: "parent", label: parentPattern, trustedDir: parent || "**" },
    { value: "all", label: "**", trustedDir: "**" },
  ];
}

function buildPathOptions(rawPath: string, displayPath?: string): PathOption[] {
  const auth = pathOptionsFor(rawPath);
  const display = displayPath ? pathOptionsFor(displayPath) : auth;
  // trustedDir comes from the virtual path (permission engine representation);
  // label comes from the real path so the user sees the actual file/directory.
  const merged = auth.map((o, i) => ({
    ...o,
    label: display[i]?.label ?? o.label,
  }));
  const seen = new Set<string>();
  return merged.filter((option) => {
    if (seen.has(option.label)) return false;
    seen.add(option.label);
    return true;
  });
}

export function PermissionScopeDialog({
  toolName,
  path,
  displayPath,
  onConfirm,
  onCancel,
}: PermissionScopeRequest) {
  // Display REAL absolute path in the dropdown labels, but keep trustedDir
  // sourced from the virtual path so permission memory still matches tools.
  const options = buildPathOptions(path, displayPath);
  const [pattern, setPattern] = useState<PathPattern>("full");
  const [scope, setScope] = useState<PermissionScope>("session");

  const current = options.find((o) => o.value === pattern) ?? options[0];

  return (
    <div
      className="agent-interaction-panel"
      data-variant="call-to-action"
      data-testid="kiro-permission-scope-dialog"
    >
      <div className="agent-interaction-panel-content-container">
        <div className="agent-interaction-panel-header">
          <span className="agent-interaction-panel-icon" />
          <span className="agent-interaction-panel-title">
            Your approval is required to continue: {toKiroTitle(toolName)}
          </span>
        </div>
        <div className="agent-interaction-panel-content">
          <div className="permission-request">
            <div className="permission-request-confirm">
              <div className="permission-request-field">
                <span className="permission-request-field-label">Path</span>
                <select
                  className="select-trigger permission-request-pattern-select"
                  aria-label="File path pattern to always allow or deny"
                  value={pattern}
                  onChange={(e) => setPattern(e.target.value as PathPattern)}
                >
                  {options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="permission-request-field">
                <span className="permission-request-field-label">Apply to</span>
                <select
                  className="select-trigger"
                  aria-label="Where the always allow or deny decision applies"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as PermissionScope)}
                >
                  <option value="user">All workspaces</option>
                  <option value="workspace">This workspace</option>
                  <option value="session">This session</option>
                </select>
              </div>
            </div>

            <div className="permission-request-actions">
              <button
                type="button"
                className="kiro-button"
                data-variant="primary"
                data-default="true"
                onClick={() =>
                  onConfirm({
                    pattern,
                    scope,
                    trustedDir: current.trustedDir,
                  })
                }
              >
                Always Allow
              </button>
              <button
                type="button"
                className="kiro-button"
                data-severity="negative"
                data-variant="outline"
                onClick={onCancel}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
