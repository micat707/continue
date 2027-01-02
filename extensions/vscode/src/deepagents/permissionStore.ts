/**
 * Loading of the DeepAgent permission policy from `.king/settings.json` files.
 *
 * The policy lives in two on-disk JSON files, NOT in VS Code's settings:
 *   - Global:   %APPDATA%/Code/User/.king/settings.json
 *   - Workspace: <first workspace folder>/.king/settings.json
 *
 * Each file stores the raw PermissionConfig directly (no `continue.` prefix,
 * no nesting). The SESSION layer is intentionally NOT persisted — it lives in
 * the DeepAgent wrapper closure (one per chat) so it is lost on restart.
 */
import * as fs from "fs/promises";
import * as fsSync from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { BRAND_DIR_NAME } from "core/util/constants";
import { DEFAULT_PERMISSION_CONFIG, PermissionConfig } from "./permissions";

function clone(cfg: PermissionConfig): PermissionConfig {
  return JSON.parse(JSON.stringify(cfg));
}

/** %APPDATA%/Code/User/.king/settings.json — matches the user's requested
 * global location (Windows). On non-Windows, fall back to homedir/.king. */
export function globalConfigPath(): string {
  const appData =
    process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(appData, "Code", "User", BRAND_DIR_NAME, "settings.json");
}

/** <first workspace folder>/.king/settings.json. Returns undefined when no
 * folder is open (a single-file window has no project location to write to). */
export function workspaceConfigPath(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return undefined;
  return path.join(folder.uri.fsPath, BRAND_DIR_NAME, "settings.json");
}

async function readConfigFile(file: string): Promise<PermissionConfig | null> {
  try {
    const raw = await fs.readFile(file, "utf-8");
    const parsed = JSON.parse(raw) as Partial<PermissionConfig>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      trustedDirs: parsed.trustedDirs ?? [],
      trustRules: parsed.trustRules ?? [],
      untrustRules: parsed.untrustRules ?? [],
      executeAllowlist: parsed.executeAllowlist ?? [],
      executeDenylist: parsed.executeDenylist ?? [],
    };
  } catch {
    return null;
  }
}

async function writeConfigFile(
  file: string,
  config: PermissionConfig,
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(config, null, 2), "utf-8");
}

export async function writeGlobalConfig(
  config: PermissionConfig,
): Promise<void> {
  await writeConfigFile(globalConfigPath(), config);
}

export async function writeWorkspaceConfig(
  config: PermissionConfig,
): Promise<void> {
  const file = workspaceConfigPath();
  if (!file) return;
  await writeConfigFile(file, config);
}

/**
 * Global-scope policy.
 *
 * Deep-merge the user's saved rules on top of the shipped defaults rather than
 * replacing the whole config, so new defaults take effect even with an older
 * saved file; explicit overrides (appended last) still win.
 */
export async function loadGlobalConfigAsync(): Promise<PermissionConfig> {
  const user = await readConfigFile(globalConfigPath());
  if (!user) return clone(DEFAULT_PERMISSION_CONFIG);
  const base = clone(DEFAULT_PERMISSION_CONFIG);
  return {
    trustedDirs: [...base.trustedDirs, ...(user.trustedDirs ?? [])],
    trustRules: [...base.trustRules, ...(user.trustRules ?? [])],
    untrustRules: [...base.untrustRules, ...(user.untrustRules ?? [])],
    executeAllowlist: [
      ...base.executeAllowlist,
      ...(user.executeAllowlist ?? []),
    ],
    executeDenylist: [
      ...(base.executeDenylist ?? []),
      ...(user.executeDenylist ?? []),
    ],
  };
}

/** Workspace-scope policy: null when no `.king/settings.json` in the workspace. */
export async function loadWorkspaceConfigAsync(): Promise<PermissionConfig | null> {
  const file = workspaceConfigPath();
  if (!file) return null;
  return readConfigFile(file);
}

/**
 * Synchronous loaders for call sites that cannot await (the rest of the
 * permission engine is synchronous). Read the small JSON file with fs sync so
 * callers keep their signatures. Returns defaults when the file is absent.
 */
function readConfigFileSync(file: string): PermissionConfig | null {
  try {
    const raw = fsSync.readFileSync(file, "utf-8");
    const parsed = JSON.parse(raw) as Partial<PermissionConfig>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      trustedDirs: parsed.trustedDirs ?? [],
      trustRules: parsed.trustRules ?? [],
      untrustRules: parsed.untrustRules ?? [],
      executeAllowlist: parsed.executeAllowlist ?? [],
      executeDenylist: parsed.executeDenylist ?? [],
    };
  } catch {
    return null;
  }
}

export function loadGlobalConfig(): PermissionConfig {
  const user = readConfigFileSync(globalConfigPath());
  if (!user) return clone(DEFAULT_PERMISSION_CONFIG);
  const base = clone(DEFAULT_PERMISSION_CONFIG);
  return {
    trustedDirs: [...base.trustedDirs, ...(user.trustedDirs ?? [])],
    trustRules: [...base.trustRules, ...(user.trustRules ?? [])],
    untrustRules: [...base.untrustRules, ...(user.untrustRules ?? [])],
    executeAllowlist: [
      ...base.executeAllowlist,
      ...(user.executeAllowlist ?? []),
    ],
    executeDenylist: [
      ...(base.executeDenylist ?? []),
      ...(user.executeDenylist ?? []),
    ],
  };
}

export function loadWorkspaceConfig(): PermissionConfig | null {
  const file = workspaceConfigPath();
  if (!file) return null;
  return readConfigFileSync(file);
}

/**
 * Persist a trusted directory chosen in the permission confirm stage.
 */
export function addTrustedDir(scope: "workspace" | "user", dir: string): void {
  if (!dir) return;
  const current = scope === "user" ? loadGlobalConfig() : loadWorkspaceConfig();
  const next = current ? clone(current) : clone(DEFAULT_PERMISSION_CONFIG);
  if (!next.trustedDirs.includes(dir)) next.trustedDirs.push(dir);
  if (scope === "user") void writeGlobalConfig(next);
  else void writeWorkspaceConfig(next);
}

/**
 * Persist a command rule chosen in the command confirm stage (Kiro's "Always
 * allow / Always deny" for shell commands): `kind` selects the allowlist or
 * the denylist in the scope's `.king/settings.json`.
 */
export function addExecuteRule(
  scope: "workspace" | "user",
  kind: "allow" | "deny",
  entry: string,
): void {
  if (!entry) return;
  const current = scope === "user" ? loadGlobalConfig() : loadWorkspaceConfig();
  const next = current ? clone(current) : clone(DEFAULT_PERMISSION_CONFIG);
  if (kind === "allow") {
    next.executeAllowlist = next.executeAllowlist ?? [];
    if (!next.executeAllowlist.includes(entry)) {
      next.executeAllowlist.push(entry);
    }
  } else {
    next.executeDenylist = next.executeDenylist ?? [];
    if (!next.executeDenylist.includes(entry)) {
      next.executeDenylist.push(entry);
    }
  }
  if (scope === "user") void writeGlobalConfig(next);
  else void writeWorkspaceConfig(next);
}
