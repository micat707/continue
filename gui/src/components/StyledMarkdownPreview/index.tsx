import { selectActiveSession } from "../../redux/slices/sessionSlice";
import { ctxItemToRifWithContents } from "core/commands/util";
import { memo, useEffect, useMemo, useRef } from "react";
import { useRemark } from "react-remark";
import rehypeKatex from "rehype-katex";
import remarkMath from "remark-math";
import styled from "styled-components";
import { visit } from "unist-util-visit";
import { v4 as uuidv4 } from "uuid";
import {
  defaultBorderRadius,
  vscBackground,
  vscEditorBackground,
  vscForeground,
} from "..";
import useUpdatingRef from "../../hooks/useUpdatingRef";
import { useAppSelector } from "../../redux/hooks";
import { selectUIConfig } from "../../redux/slices/configSlice";
import { getContextItemsFromHistory } from "../../redux/thunks/updateFileSymbols";
import { getFontSize } from "../../util";
import { ToolTip } from "../gui/Tooltip";
import FilenameLink from "./FilenameLink";
import "./katex.css";
import "./markdown.css";
import EditOutcomeCard from "./EditOutcomeCard";
import MermaidBlock from "./MermaidBlock";
import ArtifactInline from "../ArtifactPanel/ArtifactInline";
import ReadOutcomeCard from "./ReadOutcomeCard";
import CommandOutcomeCard from "./CommandOutcomeCard";
import UserInputOutcomeCard from "./UserInputOutcomeCard";
import { rehypeHighlightPlugin } from "./rehypeHighlightPlugin";
import { SecureImageComponent } from "./SecureImageComponent";
import { StepContainerPreToolbar } from "./StepContainerPreToolbar";
import SymbolLink from "./SymbolLink";
import { SyntaxHighlightedPre } from "./SyntaxHighlightedPre";
import { isSymbolNotRif, matchCodeToSymbolOrFile } from "./utils";
import { fixDoubleDollarNewLineLatex } from "./utils/fixDoubleDollarLatex";
import { patchNestedMarkdown } from "./utils/patchNestedMarkdown";
import { rehypeCodeLineNumbers } from "./utils/rehypeCodeLineNumbers";
import { remarkTables } from "./utils/remarkTables";
import {
  COMMAND_CARD_LANGUAGE,
  EDIT_CARD_LANGUAGE,
  READ_CARD_LANGUAGE,
  USER_INPUT_CARD_LANGUAGE,
  rewriteDeepAgentToolBlocks,
} from "./utils/rewriteDeepAgentToolBlocks";

const StyledMarkdown = styled.div<{
  fontSize?: number;
  whiteSpace: string;
  bgColor: string;
}>`
  h1 {
    font-size: 1.25em;
  }

  h2 {
    font-size: 1.15em;
  }

  h3 {
    font-size: 1.05em;
  }

  h4 {
    font-size: 1em;
  }

  h5 {
    font-size: 0.95em;
  }

  h6 {
    font-size: 0.9em;
  }

  pre {
    white-space: ${(props) => props.whiteSpace};
    background-color: ${vscEditorBackground};
    border-radius: ${defaultBorderRadius};

    max-width: calc(100vw - 24px);
    overflow-x: scroll;
    overflow-y: hidden;

    padding: 8px;
  }

  code {
    span.line:empty {
      display: none;
    }
    word-wrap: break-word;
    border-radius: 0.3125rem;
    background-color: ${vscEditorBackground};
    font-size: ${getFontSize() - 2}px;
    font-family: var(--vscode-editor-font-family);
  }

  ul ul,
  ul ol,
  ol ul,
  ol ol {
    padding-left: 1.5em;
    margin-top: 1em;
  }

  li {
    margin-bottom: 0.8em;
  }
  li:last-child {
    margin-bottom: 0;
  }

  ul,
  ol {
    padding-left: 2em;
  }

  code:not(pre > code) {
    font-family: var(--vscode-editor-font-family);
  }

  background-color: ${(props) => props.bgColor};
  font-family:
    var(--vscode-font-family),
    system-ui,
    -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    Roboto,
    Oxygen,
    Ubuntu,
    Cantarell,
    "Open Sans",
    "Helvetica Neue",
    sans-serif;
  font-size: ${(props) => props.fontSize || getFontSize()}px;
  /* Horizontal gutter is now provided by the .kiro-chat-scroll container
     (padding: 0 8px, matching Kiro's container-level inset), so the markdown
     itself needs no horizontal padding — keep only 0. */
  padding-left: 0;
  padding-right: 0;
  color: ${vscForeground};

  p,
  li,
  ol,
  ul {
    line-height: 1.5;
  }

  * {
    word-break: break-word;
  }

  > *:last-child {
    margin-bottom: 0;
  }
`;

interface StyledMarkdownPreviewProps {
  showToolCallStatusIcon?: boolean;
  source?: string;
  className?: string;
  isRenderingInStepContainer?: boolean; // Currently only used to control the rendering of codeblocks
  scrollLocked?: boolean;
  itemIndex?: number;
  useParentBackgroundColor?: boolean;
  disableManualApply?: boolean;
  toolCallId?: string;
  expandCodeblocks?: boolean;
  collapsible?: boolean;
  /** When true, render a blinking caret at the end of the content (streaming effect). */
  isStreaming?: boolean;
}

const HLJS_LANGUAGE_CLASSNAME_PREFIX = "language-";

function getLanguageFromClassName(className: any): string | null {
  if (!className || typeof className !== "string") {
    return null;
  }

  const language = className
    .split(" ")
    .find((word) => word.startsWith(HLJS_LANGUAGE_CLASSNAME_PREFIX))
    ?.split("-")[1];

  return language ?? null;
}

function getCodeChildrenContent(children: any) {
  if (typeof children === "string") {
    return children;
  } else if (
    Array.isArray(children) &&
    children.length > 0 &&
    typeof children[0] === "string"
  ) {
    return children[0];
  }
  return undefined;
}

const StyledMarkdownPreview = memo(function StyledMarkdownPreview(
  props: StyledMarkdownPreviewProps,
) {
  // The refs are a workaround because rehype options are stored on initiation
  // So they won't use the most up-to-date state values
  // So in this case we just put them in refs

  // The logic here is to get file names from
  // 1. Context items found in past messages
  // 2. Toolbar Codeblocks found in past messages
  const history = useAppSelector((state) => selectActiveSession(state).history);
  const allSymbols = useAppSelector(
    (state) => selectActiveSession(state).symbols,
  );
  const pastFileInfo = useMemo(() => {
    const index = props.itemIndex;
    if (index === undefined) {
      return {
        symbols: [],
        rifs: [],
      };
    }
    const pastContextItems = getContextItemsFromHistory(history, index);
    const rifs = pastContextItems.map((item) =>
      ctxItemToRifWithContents(item, true),
    );
    const symbols = Object.entries(allSymbols)
      .filter((e) => pastContextItems.find((item) => item.uri!.value === e[0]))
      .map((f) => f[1])
      .flat();

    return {
      symbols,
      rifs,
    };
  }, [props.itemIndex, history, allSymbols]);
  const pastFileInfoRef = useUpdatingRef(pastFileInfo);
  const itemIndexRef = useUpdatingRef(props.itemIndex);

  const codeblockStreamIds = useRef<string[]>([]);

  const [reactContent, setMarkdownSource] = useRemark({
    remarkPlugins: [
      remarkTables,
      [
        remarkMath,
        {
          singleDollarTextMath: false,
        },
      ],
      () => (tree: any) => {
        const lastNode = tree.children[tree.children.length - 1];
        const lastCodeNode = lastNode.type === "code" ? lastNode : null;

        visit(tree, "code", (node: any) => {
          if (!node.lang) {
            node.lang = "";
          } else if (node.lang.includes(".")) {
            node.lang = node.lang.split(".").slice(-1)[0];
          }

          node.data = node.data || {};
          node.data.hProperties = node.data.hProperties || {};

          node.data.hProperties["data-islastcodeblock"] = lastCodeNode === node;
          node.data.hProperties["data-codeblockcontent"] = node.value;

          if (node.meta) {
            let meta = node.meta.split(" ");
            node.data.hProperties["data-relativefilepath"] = meta[0];
            node.data.hProperties.range = meta[1];
          }
        });
      },
    ],
    rehypePlugins: [
      rehypeKatex as any,
      {},
      rehypeHighlightPlugin(),
      rehypeCodeLineNumbers,
      // Note: An empty obj is the default behavior, but leaving this here for scaffolding to
      // add unsupported languages in the future. We will need to install the `lowlight` package
      // to use the `common` language set in addition to unsupported languages.
      // https://github.com/highlightjs/highlight.js/blob/main/SUPPORTED_LANGUAGES.md
      () => {
        let codeBlockIndex = 0;
        return (tree) => {
          visit(tree, { tagName: "pre" }, (node: any) => {
            // Add an index (0, 1, 2, etc...) to each code block.
            node.properties = { "data-codeblockindex": codeBlockIndex };
            codeBlockIndex++;
          });
        };
      },
      {},
    ],
    rehypeReactOptions: {
      components: {
        a: ({ ...aProps }) => {
          return (
            <ToolTip place="top" className="m-0 p-0" content={aProps.href}>
              <a href={aProps.href} target="_blank" className="hover:underline">
                {aProps.children}
              </a>
            </ToolTip>
          );
        },
        pre: ({ ...preProps }) => {
          const codeBlockIndex = preProps["data-codeblockindex"];

          const preChildProps = preProps?.children?.[0]?.props ?? {};
          const { className, range } = preChildProps;

          // An edit_file / read_file card replaces the whole fenced block —
          // no code block toolbar and no <pre> wrapper, it renders as a
          // standalone card.
          if (
            typeof className === "string" &&
            (className.includes(`language-${EDIT_CARD_LANGUAGE}`) ||
              className.includes(`language-${READ_CARD_LANGUAGE}`) ||
              className.includes(`language-${COMMAND_CARD_LANGUAGE}`) ||
              className.includes(`language-${USER_INPUT_CARD_LANGUAGE}`))
          ) {
            return <>{preProps.children}</>;
          }

          const relativeFilePath = preChildProps["data-relativefilepath"];
          const codeBlockContent = preChildProps["data-codeblockcontent"];

          if (!props.isRenderingInStepContainer) {
            return <SyntaxHighlightedPre {...preProps} />;
          }

          // Bare fences (``` with no language) used to be classified as a
          // one-line terminal command by isTerminalCodeBlock, producing a bogus
          // "Run" button for things like echoed file contents. Fall back to
          // `text` so the toolbar shows a language label and never runs it.
          // SyntaxHighlightedPre still uses the original className, so this
          // only affects the toolbar, not highlighting.
          const detectedLanguage = getLanguageFromClassName(className);
          const language = detectedLanguage ?? "text";

          const isLastCodeblock = preChildProps["data-islastcodeblock"];

          if (codeblockStreamIds.current[codeBlockIndex] === undefined) {
            codeblockStreamIds.current[codeBlockIndex] = uuidv4();
          }

          return (
            <StepContainerPreToolbar
              showToolCallStatusIcon={props.showToolCallStatusIcon}
              codeBlockContent={codeBlockContent}
              itemIndex={itemIndexRef.current}
              codeBlockIndex={codeBlockIndex}
              language={language}
              relativeFilepath={relativeFilePath}
              isLastCodeblock={isLastCodeblock}
              range={range}
              codeBlockStreamId={codeblockStreamIds.current[codeBlockIndex]} // ignored if toolCallId stream state is found
              forceToolCallId={props.toolCallId}
              expanded={props.expandCodeblocks}
              disableManualApply={
                props.disableManualApply ||
                (!relativeFilePath && !props.toolCallId)
              }
              plainTextDisplay={!relativeFilePath && !props.toolCallId}
              collapsible={props.collapsible}
            >
              <SyntaxHighlightedPre {...preProps} />
            </StepContainerPreToolbar>
          );
        },
        code: ({ ...codeProps }) => {
          if (codeProps.className?.includes(`language-${EDIT_CARD_LANGUAGE}`)) {
            // `data-codeblockcontent` is the raw fence value set by the remark
            // plugin, so it is immune to rehype-highlight splitting children.
            return (
              <EditOutcomeCard
                payload={String(
                  codeProps["data-codeblockcontent"] ??
                    getCodeChildrenContent(codeProps.children) ??
                    "",
                )}
              />
            );
          }
          if (codeProps.className?.includes(`language-${READ_CARD_LANGUAGE}`)) {
            return (
              <ReadOutcomeCard
                payload={String(
                  codeProps["data-codeblockcontent"] ??
                    getCodeChildrenContent(codeProps.children) ??
                    "",
                )}
              />
            );
          }
          if (
            codeProps.className?.includes(`language-${COMMAND_CARD_LANGUAGE}`)
          ) {
            return (
              <CommandOutcomeCard
                payload={String(
                  codeProps["data-codeblockcontent"] ??
                    getCodeChildrenContent(codeProps.children) ??
                    "",
                )}
              />
            );
          }
          if (
            codeProps.className?.includes(
              `language-${USER_INPUT_CARD_LANGUAGE}`,
            )
          ) {
            return (
              <UserInputOutcomeCard
                payload={String(
                  codeProps["data-codeblockcontent"] ??
                    getCodeChildrenContent(codeProps.children) ??
                    "",
                )}
              />
            );
          }

          const content = getCodeChildrenContent(codeProps.children);

          if (content) {
            const { symbols, rifs } = pastFileInfoRef.current;

            const matchedSymbolOrFile = matchCodeToSymbolOrFile(
              content,
              symbols,
              rifs,
            );
            if (matchedSymbolOrFile) {
              if (isSymbolNotRif(matchedSymbolOrFile)) {
                return (
                  <SymbolLink content={content} symbol={matchedSymbolOrFile} />
                );
              } else {
                return <FilenameLink rif={matchedSymbolOrFile} />;
              }
            }
          }
          if (codeProps.className?.includes("language-mermaid")) {
            const codeText = String(codeProps.children || "");
            return <MermaidBlock code={codeText} />;
          }
          return <code {...codeProps}>{codeProps.children}</code>;
        },
        img: ({ ...imgProps }) => {
          const src = imgProps.src ?? "";
          if (/^(kiro-artifact|micat-artifact):\/\//.test(src)) {
            return <ArtifactInline src={src} alt={imgProps.alt} />;
          }
          return (
            <SecureImageComponent
              src={imgProps.src}
              alt={imgProps.alt}
              title={imgProps.title}
              className={imgProps.className}
            />
          );
        },
      },
    },
  });

  useEffect(() => {
    setMarkdownSource(
      // some patches to source markdown are applied here:
      rewriteDeepAgentToolBlocks(
        fixDoubleDollarNewLineLatex(patchNestedMarkdown(props.source ?? "")),
      ),
    );
    // `allSymbols` used to be a dependency here ("trigger markdown rerender on
    // symbols change"). That forced a FULL unified re-parse + synchronous
    // rehype-highlight of every message whenever a session's symbols changed —
    // including every tab switch. It isn't needed: the `code` renderer already
    // reads the current `pastFileInfoRef`, which is a useUpdatingRef, so inline
    // symbol/file links always resolve against fresh data on the next render.
    // Streaming also keeps changing `props.source`, refreshing links anyway.
  }, [props.source]);

  const uiConfig = useAppSelector(selectUIConfig);
  const codeWrapState = uiConfig?.codeWrap ? "pre-wrap" : "pre";

  return (
    <StyledMarkdown
      fontSize={getFontSize()}
      whiteSpace={codeWrapState}
      bgColor={props.useParentBackgroundColor ? "" : vscBackground}
      className={props.isStreaming ? "continue-streaming" : undefined}
    >
      {reactContent}
    </StyledMarkdown>
  );
});

export default StyledMarkdownPreview;
