import React, { useEffect, useRef, useState } from "react";
import { tabPerf } from "../../util/tabPerf";

interface LazyMessageItemProps {
  id?: string;
  /** The newest message must always mount (streaming target + scroll anchor). */
  alwaysRender?: boolean;
  minHeight?: string;
  children: React.ReactNode;
}

/**
 * Kiro-style lazy message rendering.
 *
 * Messages far from the viewport keep a lightweight placeholder in the DOM;
 * the full subtree (StepContainer + StyledMarkdownPreview + rehype-highlight)
 * is only mounted once the message is about to scroll into view. This keeps a
 * tab switch cheap even when the target session has hundreds of messages.
 *
 * Only 300px of root margin is used (Kiro's value) so offscreen work is
 * deferred, but content is ready before the user sees it. Once rendered a
 * message stays rendered — no unmount/remount churn while scrolling.
 */
export const LazyMessageItem: React.FC<LazyMessageItemProps> = ({
  id,
  alwaysRender = false,
  minHeight,
  children,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const [shouldRender, setShouldRender] = useState(alwaysRender);

  useEffect(() => {
    if (alwaysRender && !shouldRender) setShouldRender(true);
  }, [alwaysRender, shouldRender]);

  useEffect(() => {
    if (shouldRender) return;
    const el = ref.current;
    if (!el) return;

    if (typeof IntersectionObserver === "undefined") {
      setShouldRender(true);
      return;
    }

    let disposed = false;
    const mount = () => {
      if (!disposed) {
        tabPerf("LazyMessageItem: first offscreen mount");
        setShouldRender(true);
      }
    };
    const deferMount = () => {
      const ric = (
        window as Window & {
          requestIdleCallback?: (
            cb: () => void,
            opts?: { timeout: number },
          ) => number;
        }
      ).requestIdleCallback;
      if (ric) ric(mount, { timeout: 500 });
      else window.setTimeout(mount, 0);
    };

    // The immediate parent is the scroll container (StepsDiv). Using it as the
    // root makes the 300px margin relative to the chat viewport, not the page.
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          deferMount();
        }
      },
      { root: el.parentElement ?? undefined, rootMargin: "300px 0px" },
    );
    observer.observe(el);

    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [shouldRender]);

  return (
    <div
      ref={ref}
      id={id}
      className="kiro-lazy-message"
      style={shouldRender ? { minHeight } : { minHeight: minHeight ?? "80px" }}
    >
      {shouldRender ? children : null}
    </div>
  );
};

export default LazyMessageItem;
