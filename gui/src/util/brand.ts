// MicatCode fork branding constants.
// Mirrors how Kiro rebranded Continue (title + "kiroAgent" namespace).
// NOTE: renaming the cross-cutting command/protocol namespace (continue.* ->
// micatcode.*) in core/extension is a separate, larger change and is NOT
// done here to avoid desync with the extension host.

import { BRAND_DIR_NAME } from "core/util/constants";

export const BRAND_NAME = "MicatCode";
export const BRAND_TITLE = "MicatCode";
// Hidden directory that stores MicatCode feature files (mirrors Kiro's `.kiro/`).
// Steering/Specs/Hooks/Power and global config live here. Re-exported from the
// single source of truth in core/util/constants.
export { BRAND_DIR_NAME };
/** @deprecated Use BRAND_DIR_NAME instead. */
export const BRAND_WORKSPACE_DIR = BRAND_DIR_NAME;
// Use this for any NEW protocol events added on the GUI side, e.g.
// `${BRAND_NAMESPACE}/someEvent`. Existing core events stay as-is.
export const BRAND_NAMESPACE = "micatcode";
