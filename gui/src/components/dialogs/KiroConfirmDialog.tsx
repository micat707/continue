import { useEffect, useRef } from "react";

interface KiroConfirmDialogProps {
  open: boolean;
  title: string;
  body: string;
  confirmText: string;
  cancelText?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Kiro-style confirmation dialog (mirrors `.kiro-workflow-stop-dialog` in
 *  kiro-ui-agent-chat/dist/style.css): native <dialog> with ::backdrop, compact
 *  padding, no close icon, secondary Cancel + danger-tinted confirm button. */
export function KiroConfirmDialog({
  open,
  title,
  body,
  confirmText,
  cancelText = "取消",
  onConfirm,
  onCancel,
}: KiroConfirmDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="kiro-confirm-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onCancel();
      }}
    >
      <h2 className="kiro-confirm-dialog-title">{title}</h2>
      <p className="kiro-confirm-dialog-body">{body}</p>
      <div className="kiro-confirm-dialog-actions">
        <button
          type="button"
          className="kiro-confirm-dialog-button"
          onClick={onCancel}
        >
          {cancelText}
        </button>
        <button
          type="button"
          className="kiro-confirm-dialog-button"
          data-variant="danger"
          onClick={onConfirm}
        >
          {confirmText}
        </button>
      </div>
    </dialog>
  );
}
