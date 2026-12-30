import * as fs from "fs";
import * as path from "path";

import { BaseSessionMetadata, Session } from "../index.js";
import { ListHistoryOptions } from "../protocol/core.js";

import { NEW_SESSION_TITLE } from "./constants.js";
import {
  findSessionFilePath,
  findSessionFolderPath,
  getSessionFilePath,
  getSessionMessagesPath,
  getSessionsFolderPath,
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
  list(options: ListHistoryOptions): BaseSessionMetadata[] {
    // Single source of truth: the per-workspace `sessions.json` indexes.
    // Kiro's computeWorkspaceHash([]) === "_global": an explicitly empty
    // workspaceDirectory means "no folder open", so read only the `_global`
    // bucket — never aggregate other workspaces' sessions into it.
    // Only when workspaceDirectory is omitted (undefined) do we aggregate all
    // workspace indexes for a global view (used by tests / CLI).
    const hasWorkspaceFilter = options.workspaceDirectory !== undefined;
    const filepaths = hasWorkspaceFilter
      ? [getWorkspaceSessionsListPath(options.workspaceDirectory!)]
      : this._allIndexPaths();

    let sessions: BaseSessionMetadata[] = [];
    for (const filepath of filepaths) {
      if (!fs.existsSync(filepath)) continue;
      const content = fs.readFileSync(filepath, "utf8");
      const parsed = safeParseArray<BaseSessionMetadata>(content) ?? [];
      // Filter out old format
      sessions.push(
        ...parsed.filter(
          (session: any) => typeof session.session_id !== "string",
        ),
      );
    }

    // Newest first. Each index is chronological by creation; when aggregating
    // multiple workspaces, sort by dateCreated so cross-workspace order holds.
    if (hasWorkspaceFilter) {
      sessions = sessions.reverse();
    } else {
      sessions.sort(
        (a, b) => Number(b.dateCreated ?? 0) - Number(a.dateCreated ?? 0),
      );
    }

    // Filter by workspace directory if provided (empty string => `_global` only)
    if (hasWorkspaceFilter) {
      const target = options.workspaceDirectory!.toLowerCase();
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
    // Remove the whole `sess_<sessionId>` folder (messages.jsonl + snapshots).
    const sessionFolder = findSessionFolderPath(sessionId);
    if (!sessionFolder) {
      throw new Error(
        `Session file ${getSessionFilePath(sessionId)} does not exist`,
      );
    }
    fs.rmSync(sessionFolder, { recursive: true, force: true });

    // Remove the session from every workspace index.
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

  /** All per-workspace sessions index files (no global master index). */
  private _allIndexPaths(): string[] {
    const root = getSessionsFolderPath();
    const paths: string[] = [];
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
      const messagesPath = findSessionFilePath(sessionId);
      if (!messagesPath || !fs.existsSync(messagesPath)) {
        throw new Error(`Session file for ${sessionId} does not exist`);
      }
      // One ChatHistoryItem per line (Kiro-style messages.jsonl).
      const history = fs
        .readFileSync(messagesPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
      // Session-level metadata lives in the per-workspace sessions.json index.
      const meta = this._findMetadata(sessionId);
      return {
        sessionId,
        title: meta?.title ?? NEW_SESSION_TITLE,
        workspaceDirectory: meta?.workspaceDirectory ?? "",
        history,
        ...(meta?.mode ? { mode: meta.mode } : {}),
        ...(meta?.chatModelTitle !== undefined
          ? { chatModelTitle: meta.chatModelTitle }
          : {}),
        ...(meta?.usage !== undefined ? { usage: meta.usage } : {}),
      };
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

  /** Look up a session's metadata across all index files. */
  private _findMetadata(sessionId: string): BaseSessionMetadata | undefined {
    for (const listFile of this._allIndexPaths()) {
      if (!fs.existsSync(listFile)) continue;
      const list = safeParseArray<BaseSessionMetadata>(
        fs.readFileSync(listFile, "utf-8"),
      );
      const found = list?.find((s) => s?.sessionId === sessionId);
      if (found) return found;
    }
    return undefined;
  }

  save(session: Session) {
    // Kiro-style layout: `<workspaceHash>/sess_<sessionId>/messages.jsonl`,
    // one ChatHistoryItem per line; snapshots live in the sibling `snapshots/`.
    const messagesPath = getSessionMessagesPath(
      session.sessionId,
      session.workspaceDirectory ?? "",
    );
    const jsonl = session.history
      .map((item) => JSON.stringify(item))
      .join("\n");
    fs.writeFileSync(messagesPath, jsonl ? jsonl + "\n" : "", "utf8");

    const messageCount = session.history.filter(
      (item) => item.message.role === "assistant",
    ).length;

    // Single source of truth: only the per-workspace index. A global view is
    // derived by aggregating these indexes in list(), so no duplicate master
    // file needs to be maintained.
    for (const listFilePath of [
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

        const extra = {
          ...(session.mode ? { mode: session.mode } : {}),
          ...(session.chatModelTitle !== undefined
            ? { chatModelTitle: session.chatModelTitle }
            : {}),
          ...(session.usage !== undefined ? { usage: session.usage } : {}),
        };
        let found = false;
        for (const meta of sessionsList) {
          if (meta.sessionId === session.sessionId) {
            meta.title = session.title;
            meta.workspaceDirectory = session.workspaceDirectory;
            meta.messageCount = messageCount;
            Object.assign(meta, extra);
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
            ...extra,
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
