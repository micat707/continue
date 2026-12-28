import * as fs from "fs";
import * as path from "path";

import { BaseSessionMetadata, Session } from "../index.js";
import { ListHistoryOptions } from "../protocol/core.js";

import { NEW_SESSION_TITLE } from "./constants.js";
import {
  findSessionFilePath,
  getSessionFilePath,
  getSessionsFolderPath,
  getSessionsListPath,
  getWorkspaceSessionsFolderPath,
  getWorkspaceSessionsListPath,
} from "./paths.js";
function safeParseArray<T>(
  value: string,
  errorMessage: string = "Error parsing array",
): T[] | undefined {
  try {
    return JSON.parse(value) as T[];
  } catch (e: any) {
    console.warn(`${errorMessage}: ${e}`);
    return undefined;
  }
}

export class HistoryManager {
  private migrationDone = false;

  /**
   * One-time migration from the legacy flat layout (`sessions/<uuid>.json` +
   * one global `sessions.json`) to the Kiro-style per-workspace layout
   * (`sessions/<workspaceHash>/<uuid>.json`). Uses a marker file so it runs at
   * most once per install. Originals are kept as a fallback, never deleted.
   */
  private migrateLegacyLayout(): void {
    if (this.migrationDone) return;
    this.migrationDone = true;

    const root = getSessionsFolderPath();
    const marker = path.join(root, ".workspace-migration-v1");
    if (fs.existsSync(marker)) return;

    try {
      const listPath = getSessionsListPath();
      const raw = fs.existsSync(listPath)
        ? fs.readFileSync(listPath, "utf8")
        : "[]";
      const metadata = safeParseArray<BaseSessionMetadata>(raw) ?? [];

      // Group legacy metadata by workspace so we can build each workspace's
      // index file as well as copy the session bodies.
      const byWorkspace = new Map<string, BaseSessionMetadata[]>();
      for (const item of metadata) {
        if (!item || typeof item.sessionId !== "string") continue;
        const ws = item.workspaceDirectory ?? "";
        const group = byWorkspace.get(ws) ?? [];
        group.push(item);
        byWorkspace.set(ws, group);

        const legacyFile = path.join(root, `${item.sessionId}.json`);
        if (!fs.existsSync(legacyFile)) continue;
        const wsDir = getWorkspaceSessionsFolderPath(ws);
        const targetFile = path.join(wsDir, `${item.sessionId}.json`);
        if (!fs.existsSync(targetFile)) {
          fs.copyFileSync(legacyFile, targetFile);
        }
      }

      // Populate each workspace's index from its legacy metadata entries.
      for (const [ws, group] of byWorkspace) {
        const wsIndexPath = getWorkspaceSessionsListPath(ws);
        let wsIndex: BaseSessionMetadata[] = [];
        if (fs.existsSync(wsIndexPath)) {
          wsIndex =
            safeParseArray<BaseSessionMetadata>(
              fs.readFileSync(wsIndexPath, "utf8"),
            ) ?? [];
        }
        const existingIds = new Set(wsIndex.map((s) => s.sessionId));
        for (const meta of group) {
          if (!existingIds.has(meta.sessionId)) {
            wsIndex.push(meta);
          }
        }
        fs.writeFileSync(wsIndexPath, JSON.stringify(wsIndex, undefined, 2));
      }

      fs.writeFileSync(
        marker,
        JSON.stringify({ completedAt: new Date().toISOString() }),
      );
    } catch (e) {
      console.warn(`Session workspace migration failed: ${e}`);
    }
  }

  list(options: ListHistoryOptions): BaseSessionMetadata[] {
    this.migrateLegacyLayout();

    // When a specific workspace is requested, read only that workspace's
    // index (Kiro-style: only touch the relevant workspace's data).
    const filepath = options.workspaceDirectory
      ? getWorkspaceSessionsListPath(options.workspaceDirectory)
      : getSessionsListPath();
    if (!fs.existsSync(filepath)) {
      return [];
    }
    const content = fs.readFileSync(filepath, "utf8");

    let sessions = safeParseArray<BaseSessionMetadata>(content) ?? [];
    sessions = sessions
      .filter((session: any) => {
        // Filter out old format
        return typeof session.session_id !== "string";
        // Reverse to show newest first; sessions.json is chronological by creation
      })
      .reverse();

    // Filter by workspace directory if provided
    if (options.workspaceDirectory) {
      const target = options.workspaceDirectory.toLowerCase();
      sessions = sessions.filter(
        (session) =>
          typeof session.workspaceDirectory === "string" &&
          session.workspaceDirectory.toLowerCase() === target,
      );
    }

    // Apply limit and offset
    if (options.limit) {
      const offset = options.offset || 0;
      sessions = sessions.slice(offset, offset + options.limit);
    }

    return sessions;
  }

  delete(sessionId: string) {
    this.migrateLegacyLayout();

    // Locate the session file in its workspace subdirectory (or legacy flat).
    const sessionFile = findSessionFilePath(sessionId);
    if (!sessionFile || !fs.existsSync(sessionFile)) {
      // Keep the legacy message shape (with the flat path) for compatibility.
      throw new Error(
        `Session file ${getSessionFilePath(sessionId)} does not exist`,
      );
    }
    fs.unlinkSync(sessionFile);

    // Remove from both the global master index and the per-workspace index.
    for (const listFile of this._allIndexPaths()) {
      if (!fs.existsSync(listFile)) continue;
      const raw = fs.readFileSync(listFile, "utf-8");
      let list = safeParseArray<BaseSessionMetadata>(raw) ?? [];
      const next = list.filter((s) => s.sessionId !== sessionId);
      if (next.length !== list.length) {
        fs.writeFileSync(listFile, JSON.stringify(next, undefined, 2));
      }
    }
  }

  /** All sessions index files: the global master + every workspace's index. */
  private _allIndexPaths(): string[] {
    const root = getSessionsFolderPath();
    const paths: string[] = [getSessionsListPath()];
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const p = path.join(root, entry.name, "sessions.json");
        if (fs.existsSync(p)) paths.push(p);
      }
    } catch {
      // ignore
    }
    return paths;
  }

  clearAll() {
    fs.rmSync(getSessionsFolderPath(), { recursive: true, force: true });
  }

  load(sessionId: string): Session {
    try {
      this.migrateLegacyLayout();
      const sessionFile = findSessionFilePath(sessionId);
      if (!sessionFile || !fs.existsSync(sessionFile)) {
        throw new Error(`Session file for ${sessionId} does not exist`);
      }
      const session: Session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      session.sessionId = sessionId;
      return session;
    } catch (e) {
      console.log(`Error loading session: ${e}`);
      return {
        history: [],
        title: NEW_SESSION_TITLE,
        workspaceDirectory: "",
        sessionId: sessionId,
      };
    }
  }

  save(session: Session) {
    this.migrateLegacyLayout();

    // Save into the per-workspace directory (Kiro-style layout).
    // Explicitly rewriting here to influence the written key order in the file!
    const orderedSession: Session = {
      sessionId: session.sessionId,
      title: session.title,
      workspaceDirectory: session.workspaceDirectory,
      history: session.history,
    };
    if (session.mode) {
      orderedSession.mode = session.mode;
    }
    if (session.chatModelTitle !== undefined) {
      orderedSession.chatModelTitle = session.chatModelTitle;
    }
    if (session.usage !== undefined) {
      orderedSession.usage = session.usage;
    }

    const workspaceDir = getWorkspaceSessionsFolderPath(
      session.workspaceDirectory ?? "",
    );
    fs.writeFileSync(
      path.join(workspaceDir, `${session.sessionId}.json`),
      JSON.stringify(orderedSession, undefined, 2),
    );

    const messageCount = session.history.filter(
      (item) => item.message.role === "assistant",
    ).length;

    // Update both the global master index and the per-workspace index so that
    // list(all) and list(workspace) stay consistent.
    for (const listFilePath of [
      getSessionsListPath(),
      getWorkspaceSessionsListPath(session.workspaceDirectory ?? ""),
    ]) {
      try {
        let sessionsList: BaseSessionMetadata[] = [];
        if (fs.existsSync(listFilePath)) {
          const raw = fs.readFileSync(listFilePath, "utf-8");
          try {
            sessionsList = JSON.parse(raw);
          } catch (e) {
            if (raw.trim() === "") {
              sessionsList = [];
            } else {
              throw e;
            }
          }
        }

        let found = false;
        for (const meta of sessionsList) {
          if (meta.sessionId === session.sessionId) {
            meta.title = session.title;
            meta.workspaceDirectory = session.workspaceDirectory;
            meta.messageCount = messageCount;
            found = true;
            break;
          }
        }
        if (!found) {
          sessionsList.push({
            sessionId: session.sessionId,
            title: session.title,
            dateCreated: String(Date.now()),
            workspaceDirectory: session.workspaceDirectory,
            messageCount,
          });
        }

        fs.writeFileSync(
          listFilePath,
          JSON.stringify(sessionsList, undefined, 2),
        );
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new Error(
            `It looks like there is a JSON formatting error in your sessions.json file (${listFilePath}). Please fix this before creating a new session.`,
          );
        }
        throw new Error(
          `It looks like there is a validation error in your sessions.json file (${listFilePath}). Please fix this before creating a new session. Error: ${error}`,
        );
      }
    }
  }
}

const historyManager = new HistoryManager();

export default historyManager;
