import { InputModifiers } from "core";
import { useAppSelector } from "../../redux/hooks";
import { selectUseActiveFile } from "../../redux/selectors";
import { isMetaEquivalentKeyPressed } from "../../util";

interface SubmitArrowButtonProps {
  onEnter?: (modifiers: InputModifiers) => void;
  disabled?: boolean;
}

/** Kiro's send-prompt arrow button, placed at the right end of the input text
 *  row (chat-input-top-row), not in the bottom toolbar. Keeping it in the same
 *  flex row as the editor makes it shrink-proof when the panel narrows. */
export function SubmitArrowButton({
  onEnter,
  disabled,
}: SubmitArrowButtonProps) {
  const useActiveFile = useAppSelector(selectUseActiveFile);

  return (
    <button
      type="button"
      className="kiro-button kiro-submit-button"
      data-variant="submit"
      data-testid="submit-input-button"
      title="Send prompt (Enter)"
      aria-label="Send prompt (Enter)"
      onClick={(e) => {
        if (onEnter) {
          onEnter({
            useCodebase: false,
            noContext: useActiveFile
              ? isMetaEquivalentKeyPressed(e as any) || e.altKey
              : !(isMetaEquivalentKeyPressed(e as any) || e.altKey),
          });
        }
      }}
      disabled={disabled}
    >
      <i className="kiro-icon codicon codicon-arrow-up" aria-hidden="true" />
    </button>
  );
}
