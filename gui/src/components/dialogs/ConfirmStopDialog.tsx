import { useEffect, useRef } from "react";

/**
 * Kiro ConfirmStopDialog (verbatim DOM/CSS from the kiro-ui-agent-chat bundle):
 * a native <dialog> shown before stopping a run that may leave partial changes
 * behind.
 *
 *   <dialog class="kiro-workflow-stop-dialog">
 *     <h2 class="kiro-workflow-stop-dialog-title">Stop workflow?</h2>
 *     <p class="kiro-workflow-stop-dialog-body">Stopping “{name}” aborts the
 *        run immediately. A step that is mid-turn will be interrupted and may
 *        leave partial changes behind. This cannot be undone.</p>
 *     <div class="kiro-workflow-stop-dialog-actions">
 *       <button class="kiro-workflow-stop-dialog-button">Cancel</button>
 *       <button ... data-variant="danger">Stop workflow</button>
 *     </div>
 *   </dialog>
 *
 * Kiro only confirms when stopping a WORKFLOW (a run with in-flight steps /
 * partial-change risk); plain text streaming stops without asking — wire the
 * caller accordingly.
 */
export function ConfirmStopDialog({
  runName,
  open,
  onConfirm,
  onCancel,
}: {
  /** Display name of the run being stopped (Kiro: workflow name). */
  runName: string;
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="kiro-workflow-stop-dialog"
      aria-label={`Stop workflow “${runName}”?`}
      onCancel={(e) => {
        // ESC — keep the controlled open state in sync with the native dialog.
        e.preventDefault();
        onCancel();
      }}
      onMouseDown={(e) => {
        // Click on the backdrop (the <dialog> itself) dismisses.
        if (e.target === ref.current) onCancel();
      }}
    >
      <h2 className="kiro-workflow-stop-dialog-title">Stop workflow?</h2>
      <p className="kiro-workflow-stop-dialog-body">
        Stopping “{runName}” aborts the run immediately. A step that is mid-turn
        will be interrupted and may leave partial changes behind. This cannot be
        undone.
      </p>
      <div className="kiro-workflow-stop-dialog-actions">
        <button
          type="button"
          className="kiro-workflow-stop-dialog-button"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="kiro-workflow-stop-dialog-button"
          data-variant="danger"
          onClick={onConfirm}
        >
          Stop workflow
        </button>
      </div>
    </dialog>
  );
}
