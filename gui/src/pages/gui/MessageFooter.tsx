import { useEffect, useRef, useState } from "react";

interface MessageFooterProps {
  credits?: number;
  elapsedMs?: number;
  modelName?: string;
  /** The turn's message content (Markdown), used by the copy actions. */
  copyText?: string;
  /** Active session id for "Copy Conversation ID". */
  conversationId?: string;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the textarea path below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// Kiro-style footer shown once at the end of an assistant turn.
// Right-hand copy button group reproduces Kiro's `.kiro-copy-message-button`
// (9223 live DOM): 19x19 tertiary icon buttons, "Copy message" + "More options"
// menu with Copy Message as Markdown / Copy Conversation ID / Copy Request IDs.
// Request IDs are disabled rather than faked because our PromptLog has no ID.
export function MessageFooter({
  credits,
  elapsedMs,
  modelName,
  copyText = "",
  conversationId = "",
}: MessageFooterProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  async function copy(value: string) {
    if (!(await writeClipboard(value))) return;
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
  }

  if (credits == null && elapsedMs == null && !modelName) {
    return null;
  }

  return (
    <div className="kiro-message-footer kiro-turn-usage-summary">
      <div className="kiro-turn-usage-summary-left">
        {credits != null && (
          <span className="kiro-message-footer-item kiro-turn-usage-summary-item">
            Est. Credits Used: {credits.toFixed(2)}
          </span>
        )}
        {elapsedMs != null && (
          <span className="kiro-message-footer-item kiro-turn-usage-summary-item">
            Elapsed time: {Math.max(1, Math.round(elapsedMs / 1000))}s
          </span>
        )}
        {modelName && (
          <span className="kiro-message-footer-model">Model: {modelName}</span>
        )}
      </div>
      <div className="kiro-copy-message-button">
        <button
          type="button"
          className="kiro-button kiro-icon-button kiro-copy-message-trigger"
          data-variant="tertiary"
          data-purpose="default"
          data-active="false"
          data-loading="false"
          title={copied ? "Copied" : "Copy message"}
          aria-label={copied ? "Copied" : "Copy message"}
          onClick={() => void copy(copyText)}
        >
          <i
            className={`kiro-icon codicon ${copied ? "codicon-check" : "codicon-copy"}`}
          />
        </button>
        <div className="kiro-copy-more-options" ref={moreRef}>
          <button
            type="button"
            className="kiro-button kiro-icon-button kiro-copy-more-trigger"
            data-variant="tertiary"
            data-purpose="default"
            data-active={menuOpen ? "true" : "false"}
            data-loading="false"
            title="More options"
            aria-label="More options"
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            onClick={() => setMenuOpen((v) => !v)}
          >
            <i className="kiro-icon codicon codicon-ellipsis" />
          </button>
          {menuOpen && (
            <div className="kiro-copy-message-menu" role="menu">
              <button
                type="button"
                className="kiro-copy-message-option"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  void copy(copyText);
                }}
              >
                Copy Message as Markdown
              </button>
              <button
                type="button"
                className="kiro-copy-message-option"
                role="menuitem"
                disabled={!conversationId}
                onClick={() => {
                  setMenuOpen(false);
                  void copy(conversationId);
                }}
              >
                Copy Conversation ID
              </button>
              <button
                type="button"
                className="kiro-copy-message-option"
                role="menuitem"
                disabled
                title="Request IDs are not available for this turn"
              >
                Copy Request IDs
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
