import { useState } from "react";

export type PermissionScope = "session" | "workspace" | "user";
export type PathPattern = "full" | "parent" | "all";

export interface PermissionChoice {
  pattern: PathPattern;
  scope: PermissionScope;
  /** File mode: directory (or `**`) the backend remembers as trusted. */
  trustedDir?: string;
  /** Command mode: concrete allowlist/denylist entry, e.g. `git stash`. */
  commandPattern?: string;
}

export interface PermissionScopeRequest {
  toolName: string;
  /** Original virtual path — used for trustedDir / permission memory. */
  path: string;
  /** Real absolute path — display only, so the user sees the actual file. */
  displayPath?: string;
  /** Kiro confirm-stage effect: "allow" (Always allow) or "deny" (Always deny). */
  effect?: "allow" | "deny";
  /** Command mode: the full shell command being approved (field label
   * "Command", Kiro doc patterns: exact / subcommand `git stash *` / `git *`). */
  command?: string;
  onConfirm: (choice: PermissionChoice) => void;
  /** Back to the options stage (Kiro's secondary Cancel). */
  onCancel: () => void;
  /** Cancel the whole request (Kiro's bottom-bar negative Cancel). */
  onCancelAll?: () => void;
}

interface PathOption {
  value: PathPattern;
  label: string;
  trustedDir: string;
}

/** Kiro shows display titles in the approval header, not raw tool ids. */
export function toKiroTitle(name: string): string {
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

/** One "Command" dropdown option in the command confirm stage. `value` is the
 * concrete allowlist/denylist entry; `label` is Kiro's display form. */
interface CommandOption {
  value: string;
  label: string;
}

/**
 * Kiro docs (Approve for me / permissions): shell-command rules come in three
 * layers — exact match (`git stash pop`), subcommand (`git stash *`), pattern
 * (`git *`). The subcommand layer only makes sense when the second word is a
 * plain word; the backend stores the entry WITHOUT the trailing ` *` because
 * matching is prefix-based.
 */
function commandOptionsFor(command: string): CommandOption[] {
  const tokens = (command || "").trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [{ value: "", label: command || "" }];
  }
  const options: CommandOption[] = [
    { value: tokens.join(" "), label: tokens.join(" ") },
  ];
  if (tokens.length >= 2) {
    const sub = tokens.slice(0, 2).join(" ");
    options.push({ value: sub, label: `${sub} *` });
  }
  options.push({ value: tokens[0], label: `${tokens[0]} *` });
  // Dedup (a two-token command's exact and subcommand forms coincide).
  const seen = new Set<string>();
  return options.filter((o) => {
    if (seen.has(o.label)) return false;
    seen.add(o.label);
    return true;
  });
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
  effect = "allow",
  command,
  onConfirm,
  onCancel,
  onCancelAll,
}: PermissionScopeRequest) {
  // Command confirm stage (shell command approvals): the dropdown offers
  // Kiro's command pattern layers and "Apply to" gains "This workspace"
  // (commands are workspace-scoped per the Kiro permissions doc, unlike
  // out-of-workspace file paths which hide that option).
  const isCommand = typeof command === "string" && command.trim().length > 0;
  const commandOptions = commandOptionsFor(command ?? "");
  // File mode: display REAL absolute path in the dropdown labels, but keep
  // trustedDir sourced from the virtual path so permission memory matches tools.
  const pathOpts = buildPathOptions(path, displayPath);
  const [commandPattern, setCommandPattern] = useState(
    commandOptions[0]?.value ?? "",
  );
  const [pattern, setPattern] = useState<PathPattern>("full");
  const [scope, setScope] = useState<PermissionScope>("session");

  const currentPath = pathOpts.find((o) => o.value === pattern) ?? pathOpts[0];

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
            {isCommand ? (
              <>Your approval is required to continue: {command}</>
            ) : (
              <>
                Your approval is required to continue: {toKiroTitle(toolName)}
              </>
            )}
          </span>
        </div>
        <div className="agent-interaction-panel-content">
          <div className="permission-request">
            <div className="permission-request-confirm">
              <div className="permission-request-field">
                <span className="permission-request-field-label">
                  {isCommand ? "Command" : "Path"}
                </span>
                {isCommand ? (
                  <select
                    className="select-trigger permission-request-pattern-select"
                    aria-label="Command pattern to always allow or deny"
                    value={commandPattern}
                    onChange={(e) => setCommandPattern(e.target.value)}
                  >
                    {commandOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <select
                    className="select-trigger permission-request-pattern-select"
                    aria-label="File path pattern to always allow or deny"
                    value={pattern}
                    onChange={(e) => setPattern(e.target.value as PathPattern)}
                  >
                    {pathOpts.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="permission-request-field">
                <span className="permission-request-field-label">Apply to</span>
                {/* Kiro: out-of-workspace files hide "This workspace" (two
                    options, live-verified); shell commands get all three. */}
                <select
                  className="select-trigger"
                  aria-label="Where the always allow or deny decision applies"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as PermissionScope)}
                >
                  <option value="user">All workspaces</option>
                  {isCommand && (
                    <option value="workspace">This workspace</option>
                  )}
                  <option value="session">This session</option>
                </select>
              </div>
            </div>

            <div className="permission-request-actions">
              <button
                type="button"
                className="kiro-button"
                data-variant="primary"
                data-purpose="default"
                onClick={() =>
                  isCommand
                    ? onConfirm({
                        pattern: "full",
                        scope,
                        commandPattern,
                      })
                    : onConfirm({
                        pattern,
                        scope,
                        trustedDir: currentPath?.trustedDir,
                      })
                }
              >
                {effect === "deny" ? "Always deny" : "Always allow"}
              </button>
              {/* Kiro's confirm-stage Cancel (secondary) returns to the
                  options stage. */}
              <button
                type="button"
                className="kiro-button"
                data-variant="secondary"
                data-purpose="default"
                onClick={onCancel}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      </div>

      {onCancelAll && (
        <div className="agent-interaction-panel-bottom-bar">
          <div />
          <div className="agent-interaction-panel-actions">
            <button
              type="button"
              className="kiro-button"
              data-severity="negative"
              data-size="small"
              data-variant="outline"
              data-purpose="default"
              onClick={onCancelAll}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
