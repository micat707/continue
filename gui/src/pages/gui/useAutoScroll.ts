import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { ChatHistoryItemWithMessageId } from "../../redux/slices/sessionSlice";

function getNumUserMsgs(history: ChatHistoryItemWithMessageId[]) {
  return history.filter((msg) => msg.message.role === "user").length;
}

/** Treat as "at the bottom" within this many px. Kiro's chat uses 50px. */
const BOTTOM_TOLERANCE = 50;
/** Absorb our own pin-induced scroll events for this long, so a fast follow-up
 *  (streaming writes several chunks within the window) never flips follow off. */
const PROGRAMMATIC_WINDOW_MS = 250;
/** Gap between the newest content and the composer / floating approval card. */
const SAFE_GAP_PX = 20;
/** Default bottom band (above the composer) that is NEVER writable by the
 *  streaming content: the floating approval / review-changes / tool-call /
 *  summary card lives in this zone. Sized to fit a typical DeepAgent approval
 *  card (command description clamped to 3 lines in ReviewChangesCard, so the
 *  card height is capped at ~226px) so the band is ALREADY tall enough before
 *  the card appears — the card fills the reserved space instead of pushing the
 *  conversation up, and leaving it does not let the conversation drop back down.
 *  The band is a per-session high-water mark: it only ever grows (for an
 *  unusually tall card) and never shrinks, so content never moves when cards
 *  come and go. Sized at 232 so paddingBottom starts at 252px (>= 226+4+20),
 *  avoiding the delayed band jump that caused a visible second pin when the
 *  approval card mounted. */
const RESERVE_PX = 232;
/** Ignore height changes while an expand/collapse reveal animation is running. */
const INTERACTION_MUTE_MS = 300;

// Diagnostic trace, gated by a runtime switch so streaming output never floods
// the webview console/IPC (which can stall window teardown). Off by default.
// Toggle from the webview DevTools console with `__setAutoscrollTrace(true)` or
// `localStorage.setItem("kiro.autoscrollTrace", "1")`; either takes effect on the
// very next log and persists across reloads.
const TRACE_KEY = "kiro.autoscrollTrace";
const isTraceOn = () => localStorage.getItem(TRACE_KEY) === "1";
(window as any).__setAutoscrollTrace = (on: boolean) => {
  localStorage.setItem(TRACE_KEY, on ? "1" : "0");
  return on;
};
const trace = (...args: unknown[]) => {
  if (isTraceOn()) console.log(...args);
};
const debug = (...args: unknown[]) => trace("[autoscroll]", ...args);

// How many px of the composer (.kiro-chat-input) overlap the bottom edge of the
// scroll viewport. In the two-layer flex layout (Chat.tsx) the composer sits
// BELOW the scroll, so this measures ~0; a value > 0 would mean the composer is
// effectively overlaying the list (legacy layout) and hiding content. Logged
// with every pin so the real geometry is visible in the console.
const getComposerOverlap = (elem: HTMLElement): number => {
  const composer = elem.parentElement?.querySelector(
    ".kiro-chat-input",
  ) as HTMLElement | null;
  if (!composer) return -1;
  const covered =
    elem.getBoundingClientRect().bottom - composer.getBoundingClientRect().top;
  return covered > 0 ? Math.round(covered) : 0;
};

export const useAutoScroll = (
  ref: React.RefObject<HTMLDivElement | null>,
  history: ChatHistoryItemWithMessageId[],
  isStreaming?: boolean,
  sessionId?: string,
  /** Called once the restored body's height has settled (markdown/tool cards
   *  finished growing). Chat uses it to release the loading gate. */
  onSettled?: (id: string) => void,
) => {
  const numUserMsgs = useMemo(() => getNumUserMsgs(history), [history.length]);
  // Keep the latest streaming flag reachable from the observer callbacks,
  // which are installed once and must not be torn down on every chunk.
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  // Keep the settle callback reachable without re-arming the effect on every
  // render (its identity changes each render in Chat).
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  // Shared with the session-snap layout effect so a programmatic snap there is
  // not mistaken for a user scroll-up (which would flip `follow` off and stop
  // later pins while the loaded messages finish laying out).
  const programmaticUntilRef = useRef(0);
  const interactionMutedUntilRef = useRef(0);
  const settlingUntilRef = useRef(0);
  const followRef = useRef(true);
  const prevHistoryGeomRef = useRef<
    { sessionId?: string; height: number } | undefined
  >(undefined);

  useEffect(() => {
    const elem = ref.current;
    if (!elem) return;

    // follow = true means "keep the newest content pinned to the bottom".
    // It is on while the user is at the bottom, and we refresh it after every
    // programmatic pin — during streaming pins happen on every chunk, so the
    // 250ms ignore-window keeps follow true continuously. A genuine user
    // scroll-up (outside any pin window) flips it off, and it only resumes when
    // they scroll back to the bottom.
    let follow = true;
    let lastScrollHeight = elem.scrollHeight;
    let lastClientHeight = elem.clientHeight;

    // Per-session high-water bottom band. The newest content ALWAYS stops at
    // least SAFE_GAP_PX above the composer, and the floating approval / review
    // card lives in the RESERVE_PX zone above it. The band is MONOTONIC — it
    // starts at RESERVE_PX + SAFE_GAP_PX (already tall enough for a typical
    // approval card), grows only if an unusually tall card shows up, and NEVER
    // shrinks back while this session is open (effect re-runs on session
    // switch, resetting the high-water). Because paddingBottom never changes
    // when a card appears/disappears, scrollHeight stays constant, so neither
    // `maybeFollow` pinning nor browser scrollTop clamping ever moves the
    // conversation up or down around an approval card.
    // Seed from the paddingBottom already on the element: this effect re-runs
    // on every history.length change, so re-seeding from RESERVE_PX alone would
    // shrink a high-water band that grew for a tall card earlier in the session.
    const seededBand =
      (Number.parseInt(elem.style.paddingBottom, 10) || 0) - SAFE_GAP_PX;
    let bandHighWater = Math.max(RESERVE_PX, seededBand);
    const recomputeBand = () => {
      const stripEl = elem.parentElement?.querySelector(
        ".kiro-chat-input .kiro-lump",
      ) as HTMLElement | null;
      const measured = stripEl
        ? Math.ceil(stripEl.getBoundingClientRect().height) + 4
        : 0;
      if (measured > bandHighWater) bandHighWater = measured;
      const next = bandHighWater + SAFE_GAP_PX;
      // Quantize + hysteresis: a 1px measurement wobble must not toggle
      // paddingBottom and re-trigger the observers every frame.
      const quantized = Math.ceil(next / 4) * 4;
      const current = Number.parseInt(elem.style.paddingBottom, 10) || 0;
      if (Math.abs(current - quantized) >= 2) {
        elem.style.paddingBottom = `${quantized}px`;
      }
    };
    let bandTimer = 0;
    const scheduleBandRecompute = (reason: string) => {
      if (bandTimer) window.clearTimeout(bandTimer);
      bandTimer = window.setTimeout(() => {
        bandTimer = 0;
        const before = elem.style.paddingBottom;
        recomputeBand();
        if (elem.style.paddingBottom !== before) {
          const stripEl = elem.parentElement?.querySelector(
            ".kiro-chat-input .kiro-lump",
          ) as HTMLElement | null;
          const lumpH = stripEl
            ? Math.round(stripEl.getBoundingClientRect().height)
            : -1;
          trace(
            "[tabScroll] band update",
            reason,
            before || "0px",
            "→",
            elem.style.paddingBottom,
            `lumpH=${lumpH} st=${elem.scrollTop} sh=${elem.scrollHeight}`,
          );
        }
      }, 120);
    };
    recomputeBand();
    trace("[tabScroll] PROBE BUILD jitter-v28");
    trace(
      "[tabScroll] effect setup",
      `st=${elem.scrollTop} sh=${elem.scrollHeight} ch=${elem.clientHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
    );

    const onScroll = () => {
      const now = performance.now();
      const isAtBottom =
        elem.scrollHeight - elem.scrollTop - elem.clientHeight <
        BOTTOM_TOLERANCE;
      const wasFollow = follow;
      follow = now < programmaticUntilRef.current ? true : isAtBottom;
      followRef.current = follow;
      if (follow !== wasFollow) {
        debug("follow →", follow, {
          st: elem.scrollTop,
          sh: elem.scrollHeight,
          ch: elem.clientHeight,
        });
      }
    };
    elem.addEventListener("scroll", onScroll);

    // Jitter probe: armed when a details/diff panel is expanded. Samples
    // geometry for 800ms so we can prove whether scrollTop is actually moving
    // during the reveal animation, even when auto-scroll pins are suppressed.
    let jitterFrame = 0;
    let jitterUntil = 0;
    let jitterStartedAt = 0;
    let jitterChanges = 0;
    let lastProbeSt = elem.scrollTop;
    let lastProbeSh = elem.scrollHeight;
    let lastProbeCh = elem.clientHeight;
    let minSt = lastProbeSt;
    let maxSt = lastProbeSt;
    let minSh = lastProbeSh;
    let maxSh = lastProbeSh;

    const jitterProbe = () => {
      const now = performance.now();
      const st = elem.scrollTop;
      const sh = elem.scrollHeight;
      const ch = elem.clientHeight;
      if (st !== lastProbeSt || sh !== lastProbeSh || ch !== lastProbeCh) {
        jitterChanges += 1;
        minSt = Math.min(minSt, st);
        maxSt = Math.max(maxSt, st);
        minSh = Math.min(minSh, sh);
        maxSh = Math.max(maxSh, sh);
        trace(
          "[tabScroll] jitter-probe",
          `+${Math.round(now - jitterStartedAt)}ms`,
          `st ${lastProbeSt}→${st} sh ${lastProbeSh}→${sh} ch ${lastProbeCh}→${ch}`,
          `muted=${now < interactionMutedUntilRef.current}`,
        );
        lastProbeSt = st;
        lastProbeSh = sh;
        lastProbeCh = ch;
      }
      if (now < jitterUntil) {
        jitterFrame = requestAnimationFrame(jitterProbe);
      } else {
        jitterFrame = 0;
        trace(
          "[tabScroll] jitter-summary",
          `changes=${jitterChanges} st=${minSt}..${maxSt} (Δ${maxSt - minSt})`,
          `sh=${minSh}..${maxSh} (Δ${maxSh - minSh})`,
        );
      }
    };

    const armJitterProbe = (reason: string) => {
      const now = performance.now();
      interactionMutedUntilRef.current = now + INTERACTION_MUTE_MS;
      jitterUntil = now + 800;
      trace("[tabScroll] mute toggle", reason, `${INTERACTION_MUTE_MS}ms`);
      if (jitterFrame) return;
      jitterStartedAt = now;
      jitterChanges = 0;
      minSt = maxSt = lastProbeSt = elem.scrollTop;
      minSh = maxSh = lastProbeSh = elem.scrollHeight;
      lastProbeCh = elem.clientHeight;
      jitterFrame = requestAnimationFrame(jitterProbe);
    };

    // Attribute any significant growth of the message body (scrollHeight minus
    // reserved paddingBottom) to the specific child element(s) that grew, so
    // logs can distinguish "the approval box pushed content" from "a new
    // message / tool card genuinely grew the body".
    let lastBodyAttributionAt = 0;
    let lastAttributedBodyH = 0;
    const attributeBodyGrowth = () => {
      const pb = Number.parseInt(elem.style.paddingBottom, 10) || 0;
      const bodyH = elem.scrollHeight - pb;
      const now = performance.now();
      if (now - lastBodyAttributionAt < 300) return;
      if (bodyH - lastAttributedBodyH < 24) return;
      lastBodyAttributionAt = now;
      lastAttributedBodyH = bodyH;
      const kids = Array.from(elem.children)
        .map((child, i) => {
          const h = Math.round(child.getBoundingClientRect().height);
          const cls =
            (typeof child.className === "string" ? child.className : "")
              .split(/\s+/)
              .slice(0, 3)
              .join(".") || "(no-class)";
          return `${i}:${child.tagName.toLowerCase()}.${cls}=${h}`;
        })
        .filter((s) => !s.endsWith("=0"));
      trace(
        "[tabScroll] body-grow-src",
        `bodyH=${bodyH} pb=${pb} st=${elem.scrollTop} ch=${elem.clientHeight}`,
        kids.slice(-8).join(" | "),
      );
    };

    const maybeFollow = (reason: string) => {
      attributeBodyGrowth();
      const muted = performance.now() < interactionMutedUntilRef.current;
      const streamingNow = !!isStreamingRef.current;
      const contentGrew = elem.scrollHeight > lastScrollHeight;
      const viewportShrank = elem.clientHeight < lastClientHeight;
      // During streaming, DOM text can grow inside a nested scroll container
      // (e.g. a tool Result box) without changing this element's scrollHeight.
      // Treat any mutation while streaming as growth so the newest line stays
      // visible above the stop bar.
      const grew = contentGrew || (streamingNow && reason === "mutate");
      if (muted && (grew || viewportShrank)) {
        trace(
          "[tabScroll] pin SKIP (muted)",
          reason,
          `st=${elem.scrollTop} sh=${elem.scrollHeight} ch=${elem.clientHeight}`,
        );
      }
      // Expand/collapse reveal animations grow scrollHeight frame by frame.
      // Pinning on each frame is what makes the page visibly tremble when a
      // details/diff panel is opened, so let the animation finish untouched.
      if (!muted && (grew || viewportShrank)) {
        // Viewport SHRINK (composer grows: stream bar / review card) re-pins so
        // the bottom stays visible; viewport GROW (turn end, reservation
        // released) must NOT re-pin to the absolute bottom — the browser keeps
        // scrollTop (content stays put) and the freed space appears below, so
        // the conversation never "drops". Pinning to bottom on a grow would yank
        // it down by the freed amount.
        // While streaming, always keep the tail visible even if a stray
        // scroll event flipped `follow` off — that is exactly the case where
        // new text lands under the sticky stop/composer bar.
        if (follow || streamingNow) {
          // Explicit "instant" overrides any inherited scroll-behavior, and
          // guarantees the scroll event lands immediately (well inside the
          // programmatic window).
          const stBefore = elem.scrollTop;
          const pb = Number.parseInt(elem.style.paddingBottom, 10) || 0;
          const stripEl = elem.parentElement?.querySelector(
            ".kiro-chat-input .kiro-lump",
          ) as HTMLElement | null;
          const lumpH = stripEl
            ? Math.round(stripEl.getBoundingClientRect().height)
            : -1;
          const composerH = Math.round(
            (
              elem.parentElement?.querySelector(
                ".kiro-chat-input",
              ) as HTMLElement | null
            )?.getBoundingClientRect().height ?? -1,
          );
          elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
          programmaticUntilRef.current =
            performance.now() + PROGRAMMATIC_WINDOW_MS;
          trace(
            "[tabScroll] pin",
            reason,
            `st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} ch=${elem.clientHeight} pb=${pb} bodyH=${elem.scrollHeight - pb} lumpH=${lumpH} composerH=${composerH} session=${sessionId?.slice(0, 8)}`,
          );
          debug(reason, "pin", {
            sh: elem.scrollHeight,
            ch: elem.clientHeight,
            overlap: getComposerOverlap(elem),
          });
        } else {
          debug(reason, "SKIP — not following", {
            st: elem.scrollTop,
            sh: elem.scrollHeight,
            ch: elem.clientHeight,
          });
        }
      }
      lastScrollHeight = elem.scrollHeight;
      lastClientHeight = elem.clientHeight;
    };

    let observerFrame = 0;
    const observer = new ResizeObserver(() => {
      if (
        elem.scrollHeight !== lastScrollHeight ||
        elem.clientHeight !== lastClientHeight
      ) {
        trace(
          "[tabScroll] resize",
          `st=${elem.scrollTop} sh=${lastScrollHeight}→${elem.scrollHeight} ch=${lastClientHeight}→${elem.clientHeight}`,
        );
      }
      // Never write scrollTop from inside the ResizeObserver callback; defer
      // the pin to the next frame so Chrome does not report an undelivered
      // resize notification loop.
      if (observerFrame) return;
      observerFrame = requestAnimationFrame(() => {
        observerFrame = 0;
        maybeFollow("resize");
      });
    });
    observer.observe(elem);
    Array.from(elem.children).forEach((child) => observer.observe(child));

    // Two triggers for content growth:
    // 1. MutationObserver — streaming writes DOM nodes/text directly; any such
    //    mutation means content may have grown, even when no observed box
    //    resized.
    // 2. composerObserver — IF the composer effectively overlays the list
    //    (legacy layout; the CSS comment claims it does even though the flex
    //    layout says otherwise), its growth does NOT resize the scroll element
    //    and only this observer catches the card appearing. In the two-layer
    //    layout it is redundant but harmless.
    const mutation = new MutationObserver((records) => {
      const expanded = records.some(
        (record) =>
          record.type === "attributes" &&
          ["data-open", "aria-expanded", "hidden"].includes(
            record.attributeName ?? "",
          ),
      );
      if (expanded) {
        const rec = records.find(
          (record) =>
            record.type === "attributes" &&
            ["data-open", "aria-expanded", "hidden"].includes(
              record.attributeName ?? "",
            ),
        );
        const attr = rec?.attributeName;
        const target = rec?.target as HTMLElement | undefined;
        const oldVal = rec?.oldValue ?? "?";
        const newVal = target?.getAttribute(attr ?? "") ?? "(removed)";
        // data-open / aria-expanded "false" = collapsing; "true" = expanding.
        const collapse =
          attr === "hidden" ? newVal !== "(removed)" : newVal === "false";
        const tag = target?.tagName.toLowerCase() ?? "?";
        const testid = target?.getAttribute("data-testid");
        const cls =
          typeof target?.className === "string"
            ? target.className.split(/\s+/).slice(0, 3).join(".")
            : "";
        const pb = Number.parseInt(elem.style.paddingBottom, 10) || 0;
        trace(
          "[tabScroll] collapse-toggle",
          collapse ? "COLLAPSE" : "EXPAND",
          `${attr}: ${oldVal}→${newVal}`,
          `${tag}${testid ? "#" + testid : ""}${cls ? "." + cls : ""}`,
          `st=${elem.scrollTop} sh=${elem.scrollHeight} bodyH=${elem.scrollHeight - pb} ch=${elem.clientHeight} pb=${pb}`,
        );
        armJitterProbe(`${collapse ? "collapse" : "expand"}:${attr}`);
      }
      // MutationObserver callbacks run before paint. Pin synchronously here so
      // restored markdown/tool cards grow without a visible one-frame jump;
      // ResizeObserver callbacks stay deferred to avoid resize loops.
      maybeFollow("mutate");
    });
    mutation.observe(elem, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-open", "aria-expanded", "hidden"],
    });

    // Diagnostics: log every pointer-down in the webview and arm the geometry
    // probe for any pointer event inside the chat. This catches click targets
    // that stop propagation and identifies what actually opens the panel.
    const onAnyPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest(
        '[aria-expanded], [data-testid^="toggle-"], .agent-outcome-summary, .session-changes-title-toggle, .session-changes-group-head, [title*="Toggle"], [title*="展示"]',
      );
      const inChat = elem.contains(target);
      const path = event
        .composedPath()
        .slice(0, 8)
        .map((node) => {
          if (!(node instanceof Element)) return "";
          const tag = node.tagName.toLowerCase();
          const testid = node.getAttribute("data-testid");
          const cls =
            typeof node.className === "string"
              ? node.className.split(/\s+/).slice(0, 2).join(".")
              : "";
          return `${tag}${testid ? `#${testid}` : ""}${cls ? `.${cls}` : ""}`;
        })
        .filter(Boolean)
        .join(" < ");
      trace(
        "[tabScroll] pointer",
        `inChat=${inChat}`,
        `expand=${trigger ? "yes" : "no"}`,
        path,
      );
      if (trigger || inChat) {
        const label =
          trigger?.getAttribute("data-testid") ||
          trigger?.getAttribute("aria-label") ||
          target.getAttribute("title") ||
          `${target.tagName.toLowerCase()}.${path}`;
        armJitterProbe(`pointer:${label}`);
      }
    };
    document.addEventListener("pointerdown", onAnyPointer, true);

    const composerEl = elem.parentElement?.querySelector(".kiro-chat-input");
    const composerObserver = composerEl
      ? new ResizeObserver(() => scheduleBandRecompute("composer"))
      : undefined;
    if (composerObserver && composerEl) {
      composerObserver.observe(composerEl);
    }

    // The floating strip (.kiro-lump) is OUT of the composer's flow, so its
    // size changes never resize the composer or the scroll element — only this
    // dedicated observer catches the approval card mounting/unmounting. The
    // actual padding write is debounced by scheduleBandRecompute, so it cannot
    // fire inside the observer callback and cause an undelivered resize loop.
    const stripEl = composerEl?.querySelector(".kiro-lump");
    const stripObserver = stripEl
      ? new ResizeObserver(() => scheduleBandRecompute("strip"))
      : undefined;
    if (stripObserver && stripEl) {
      stripObserver.observe(stripEl);
    }

    return () => {
      if (jitterFrame) cancelAnimationFrame(jitterFrame);
      if (observerFrame) cancelAnimationFrame(observerFrame);
      if (bandTimer) window.clearTimeout(bandTimer);
      observer.disconnect();
      mutation.disconnect();
      document.removeEventListener("pointerdown", onAnyPointer, true);
      composerObserver?.disconnect();
      stripObserver?.disconnect();
      elem.removeEventListener("scroll", onScroll);
    };
  }, [ref, history.length, sessionId]);

  const lastSessionHistoryRef = useRef("");
  const lastUserMsgCountRef = useRef<
    { sessionId?: string; count: number } | undefined
  >(undefined);

  // Tab switch / session load: snap before paint. The previous rAF-based snap
  // happened after React committed, so the new session was briefly painted at
  // scrollTop=0 and then visibly slid upward to the bottom.
  useLayoutEffect(() => {
    const elem = ref.current;
    if (!elem) return;
    const key = `${sessionId ?? ""}:${history.length}`;
    if (lastSessionHistoryRef.current === key) return;
    lastSessionHistoryRef.current = key;
    settlingUntilRef.current = performance.now() + 1000;

    const prev = prevHistoryGeomRef.current;
    const stBefore = elem.scrollTop;
    if (prev && prev.sessionId === sessionId && followRef.current) {
      // Kiro's useLoadMoreHistory: compensate by the exact height delta before
      // paint, so prepended/restored content does not visibly move the view.
      const delta = elem.scrollHeight - prev.height;
      if (delta > 0) {
        elem.scrollTop += delta;
        trace(
          "[tabScroll] history delta-comp",
          `delta=${delta} st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
        );
      } else {
        elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
        trace(
          "[tabScroll] session snap (layout)",
          `stBefore=${stBefore} stAfter=${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
        );
      }
    } else {
      elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
      trace(
        "[tabScroll] session snap (layout)",
        `stBefore=${stBefore} stAfter=${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
      );
    }
    programmaticUntilRef.current = performance.now() + PROGRAMMATIC_WINDOW_MS;
    prevHistoryGeomRef.current = { sessionId, height: elem.scrollHeight };
  }, [ref, sessionId, history.length]);

  // During the 1s restore window, pin after every React commit. Markdown and
  // tool cards load asynchronously; waiting for rAF/ResizeObserver let one or
  // more frames paint at the old scrollTop before the final jump.
  useLayoutEffect(() => {
    const elem = ref.current;
    if (!elem || performance.now() > settlingUntilRef.current) return;
    const stBefore = elem.scrollTop;
    const target = elem.scrollHeight - elem.clientHeight;
    if (Math.abs(stBefore - target) <= BOTTOM_TOLERANCE) return;
    elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
    programmaticUntilRef.current = performance.now() + PROGRAMMATIC_WINDOW_MS;
    trace(
      "[tabScroll] commit-pin",
      `st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
    );
  });

  // Delayed settle: loaded markdown/code/tool cards grow AFTER the layout
  // effect commits. Keep re-snapping on any height growth for ~1s so a restored
  // session ends at the newest message. This is a separate effect with NO key
  // de-dup: React StrictMode's mount→cleanup→mount re-arms it, which is exactly
  // what we need (the layout effect's snap is de-duped and would be skipped on
  // the second mount). Snaps are idempotent, so repeats are harmless.
  useEffect(() => {
    const elem = ref.current;
    if (!elem) return;
    const snap = (label: string) => {
      if (performance.now() < interactionMutedUntilRef.current) {
        trace(
          "[tabScroll] settle snap SKIP (interaction)",
          label,
          `st=${elem.scrollTop} sh=${elem.scrollHeight} ch=${elem.clientHeight}`,
        );
        return;
      }
      const stBefore = elem.scrollTop;
      elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
      programmaticUntilRef.current = performance.now() + PROGRAMMATIC_WINDOW_MS;
      trace(
        "[tabScroll] settle snap",
        label,
        `st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
      );
    };
    const raf = requestAnimationFrame(() => snap("raf"));
    let lastH = elem.scrollHeight;
    // A ResizeObserver callback that writes scrollTop synchronously is the
    // classic source of "ResizeObserver loop completed with undelivered
    // notifications": the scrollTo can relayout sticky/observed boxes, which
    // re-fires this same observer in the same frame. Chrome then logs the loop
    // warning and, in a webview, can stall teardown. Defer the snap to rAF like
    // the observer above does. Also observe ONLY elem, not every child: child
    // growth already shows up as elem.scrollHeight growth, while observing
    // children multiplies the callbacks (and thus the loop) with every message
    // and lazy-loaded card.
    let watcherFrame = 0;
    let grownHeight = 0;
    let settled = false;
    let disposed = false;
    // QUIET period: the body is "settled" only after its height has stopped
    // growing for this long. Late markdown/code/tool cards keep growing the
    // scrollHeight; each growth pushes the settle deadline out, so the loading
    // gate stays up until the restored body is genuinely stable.
    const QUIET_MS = 260;
    const HARD_CAP_MS = 2500;
    // Absolute settle deadline from effect start. Content can keep pushing the
    // quiet period out, but the gate must never stay up past this cap.
    const hardDeadline = performance.now() + HARD_CAP_MS;
    let settleTimer = 0;
    let verifyFrames = 0;
    let verifyBaseH = 0;

    const finalize = () => {
      if (settled || disposed) return;
      settled = true;
      watcher.disconnect();
      trace(
        "[MASK-DBG] SETTLE-DONE session=" +
          sessionId?.slice(0, 8) +
          " t=" +
          Math.round(performance.now()) +
          " h=" +
          elem.scrollHeight +
          " msgs=" +
          history.length +
          " verifyFrames=" +
          verifyFrames,
      );
      trace(
        "[GATE] SETTLE-DONE session=" +
          String(sessionId).slice(0, 8) +
          " hasSessionId=" +
          !!sessionId +
          " t=" +
          Math.round(performance.now()),
      );
      if (sessionId) onSettledRef.current?.(sessionId);
    };

    // A timer expiring is NOT proof the body is stable: the delayed snap()
    // scrolls to the bottom, which mounts LazyMessageItem rows / lazy tool
    // cards that were off-screen, growing scrollHeight again. So after the
    // quiet period we snap, then verify across several frames that the height
    // truly stopped changing. Any growth restarts the wait.
    const verifyStable = () => {
      if (settled || disposed) return;
      const h = elem.scrollHeight;
      if (h > verifyBaseH) {
        // Lazy rows mounted after the snap — restart the whole quiet wait.
        verifyFrames = 0;
        lastH = h;
        startSettleTimer(QUIET_MS);
        return;
      }
      verifyFrames++;
      // Require several consecutive stable frames after the snap so the
      // lazy-rendered bottom rows have all had a chance to mount.
      if (verifyFrames >= 3) {
        finalize();
      } else {
        settleTimer = window.setTimeout(verifyStable, 50);
      }
    };

    const startSettleTimer = (delay: number) => {
      window.clearTimeout(settleTimer);
      verifyFrames = 0;
      // Never wait past the absolute deadline, even if growth keeps resetting
      // the quiet period. If the deadline already passed, settle immediately.
      const remaining = hardDeadline - performance.now();
      if (remaining <= 0) {
        snap("delayed");
        finalize();
        return;
      }
      settleTimer = window.setTimeout(
        () => {
          if (settled || disposed) return;
          snap("delayed");
          // Baseline AFTER the snap; lazy rows mounted by the scroll-to-bottom
          // will push scrollHeight above this and restart the quiet wait.
          verifyBaseH = elem.scrollHeight;
          verifyFrames = 0;
          settleTimer = window.setTimeout(verifyStable, 50);
        },
        Math.min(delay, remaining),
      );
    };
    const watcher = new ResizeObserver(() => {
      if (elem.scrollHeight > lastH) {
        lastH = elem.scrollHeight;
        grownHeight = elem.scrollHeight;
        // Any growth resets the quiet period (bounded by the hard cap below).
        startSettleTimer(QUIET_MS);
        if (watcherFrame) return;
        watcherFrame = requestAnimationFrame(() => {
          watcherFrame = 0;
          if (grownHeight) {
            grownHeight = 0;
            snap("content-grow");
          }
        });
      }
    });
    watcher.observe(elem);
    // With a body already in history, start with the short quiet wait: the
    // common case (height never grows after commit) settles in ~QUIET_MS +
    // verify instead of idling for the full 2500ms hard cap. Growth pushes the
    // wait out via startSettleTimer(QUIET_MS), clamped by hardDeadline.
    // With an EMPTY history at startup, the disk body may still be in flight
    // while the gate is open — keep the long cap so we never release the gate
    // early and flash a blank "Let's build" frame before hydration. When the
    // body arrives, history.length changes and this effect re-arms on the
    // short quiet path. (Genuinely empty sessions release their gate in
    // loadSession's EMPTY-RELEASE, so settle never needs to do it for them.)
    startSettleTimer(history.length > 0 ? QUIET_MS : HARD_CAP_MS);
    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      if (watcherFrame) cancelAnimationFrame(watcherFrame);
      window.clearTimeout(settleTimer);
      watcher.disconnect();
    };
  }, [ref, sessionId, history.length]);

  // A new user message in the same session still snaps after rAF, because the
  // message DOM may grow after commit. Tab switches are skipped here: they are
  // handled pre-paint above and would otherwise cause a second visible jump.
  useEffect(() => {
    const elem = ref.current;
    if (!elem) return;
    const prev = lastUserMsgCountRef.current;
    lastUserMsgCountRef.current = { sessionId, count: numUserMsgs };
    if (!prev || prev.sessionId !== sessionId || numUserMsgs <= prev.count) {
      return;
    }
    const stBefore = elem.scrollTop;
    const raf = requestAnimationFrame(() => {
      const stBeforeRaf = elem.scrollTop;
      elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
      trace(
        "[tabScroll] new-user snap",
        `stBefore=${stBefore} stBeforeRaf=${stBeforeRaf} stAfter=${elem.scrollTop} sh=${elem.scrollHeight} session=${sessionId?.slice(0, 8)}`,
      );
    });
    return () => cancelAnimationFrame(raf);
  }, [numUserMsgs, ref, sessionId]);
};
