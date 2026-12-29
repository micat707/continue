import React from "react";
import { JSONContent } from "@tiptap/react";
import { getFontSize } from "../../util";

interface StaticUserBubbleProps {
  messageId: string;
  content: JSONContent | string | undefined;
  onEdit: (messageId: string) => void;
}

/**
 * Render a TipTap JSONContent (or plain-text fallback) as static React nodes.
 * Mirrors the settled editor's DOM so historical user bubbles cost zero
 * ProseMirror instances and zero Redux subscriptions, while looking identical.
 */
function renderNode(node: JSONContent, key: string): React.ReactNode {
  const children = node.content?.map((child, i) =>
    renderNode(child, `${key}-${i}`),
  );

  switch (node.type) {
    case "doc":
      return <React.Fragment key={key}>{children}</React.Fragment>;
    case "paragraph":
      return (
        <p key={key} className="my-1">
          {children?.length ? children : <br />}
        </p>
      );
    case "text": {
      let el: React.ReactNode = node.text ?? "";
      for (const mark of node.marks ?? []) {
        if (mark.type === "bold") el = <strong>{el}</strong>;
        else if (mark.type === "italic") el = <em>{el}</em>;
        else if (mark.type === "code") el = <code>{el}</code>;
        else if (mark.type === "strike") el = <s>{el}</s>;
        else if (mark.type === "link")
          el = (
            <a href={mark.attrs?.href} target="_blank" rel="noreferrer">
              {el}
            </a>
          );
      }
      return <React.Fragment key={key}>{el}</React.Fragment>;
    }
    case "hardBreak":
      return <br key={key} />;
    case "image":
      return (
        <img
          key={key}
          src={node.attrs?.src}
          alt=""
          className="mx-1 max-h-[210px] max-w-full object-contain"
        />
      );
    case "mention":
      return (
        <span key={key} className="mention">
          @{node.attrs?.label ?? node.attrs?.id ?? ""}
        </span>
      );
    case "codeBlock":
      return (
        <pre key={key}>
          <code>{children}</code>
        </pre>
      );
    case "promptBlock":
      return (
        <span key={key} className="prompt-block">
          {node.attrs?.item?.name ?? ""}
        </span>
      );
    case "slashCommand":
      return null;
    default:
      return children ? (
        <React.Fragment key={key}>{children}</React.Fragment>
      ) : null;
  }
}

function renderStaticContent(
  content: JSONContent | string | undefined,
): React.ReactNode {
  if (!content) return null;
  if (typeof content === "string") {
    return content.split("\n").map((line, i) => (
      <p key={i} className="my-1">
        {line || <br />}
      </p>
    ));
  }
  return renderNode(content, "root");
}

/**
 * Static rendering of a settled user message. The DOM skeleton mirrors the
 * settled `ContinueInputBox` / `TipTapEditor` tree so every `.kiro-user-bubble`
 * rule in kiro-theme.css keeps applying with zero visual difference. Clicking
 * the bubble mounts the real editable `ContinueInputBox` for that one message.
 */
export const StaticUserBubble: React.FC<StaticUserBubbleProps> = React.memo(
  ({ messageId, content, onEdit }) => (
    <div
      className="kiro-user-bubble kiro-user-bubble--static"
      onClick={() => onEdit(messageId)}
      title="Click to edit"
    >
      <div className="relative flex flex-col px-2">
        <div className="kiro-bubble-frame">
          <div className="relative w-full">
            <div className="kiro-input-box cursor-pointer">
              <div className="kiro-input-content px-2.5 pb-1 pt-2">
                <div className="scroll-container">
                  <div
                    className="ProseMirror tiptap overflow-hidden outline-none"
                    style={{ fontSize: `${getFontSize()}px` }}
                  >
                    {renderStaticContent(content)}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  ),
);

export default StaticUserBubble;
