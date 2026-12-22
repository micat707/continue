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
 *  streaming content: the floating review-changes / tool-call / summary card
 *  lives in this zone. So by default the content stream stops SAFE_GAP_PX above
 *  the CARD's top edge and is never written behind the card. When an actual
 *  card is taller than this, the band grows to the measured height (and only
 *  grows — it never shrinks back below RESERVE_PX), so a taller card causes at
 *  most a tiny one-time settle, never the big "shove up" we used to get when
 *  the band was only created after the card mounted. */
const RESERVE_PX = 140;
/** Ignore height changes while an expand/collapse reveal animation is running. */
const INTERACTION_MUTE_MS = 300;

// Diagnostic trace — filter the webview console with "[autoscroll]". Uses
// console.log (NOT debug) because DevTools hides console.debug unless the
// Verbose level is enabled.
const debug = (...args: unknown[]) => console.log("[autoscroll]", ...args);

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
) => {
  const numUserMsgs = useMemo(() => getNumUserMsgs(history), [history.length]);
  // Keep the latest streaming flag reachable from the observer callbacks,
  // which are installed once and must not be torn down on every chunk.
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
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

    // Constant bottom band. The newest content ALWAYS stops at least SAFE_GAP_PX
    // above the composer, and (because the floating approval card occupies the
    // RESERVE_PX zone above the composer) it is effectively kept SAFE_GAP_PX
    // above the card's top edge too. The band is the max of the card's measured
    // height and RESERVE_PX, so a tall (multi-file) card grows the band instead
    // of being covered, but the band never drops below RESERVE_PX — content
    // never writes into the card zone, and a card never shoves the conversation
    // up because the zone was already reserved from the very start.
    const recomputeBand = () => {
      const stripEl = elem.parentElement?.querySelector(
        ".kiro-chat-input .kiro-lump",
      ) as HTMLElement | null;
      const measured = stripEl
        ? Math.ceil(stripEl.getBoundingClientRect().height) + 4
        : 0;
      const next = Math.max(measured, RESERVE_PX) + SAFE_GAP_PX;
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
          console.log(
            "[tabScroll] band update",
            reason,
            before || "0px",
            "→",
            elem.style.paddingBottom,
          );
        }
      }, 120);
    };
    recomputeBand();
    console.log("[tabScroll] PROBE BUILD jitter-v25");
    console.log(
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
        console.log(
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
        console.log(
          "[tabScroll] jitter-summary",
          `changes=${jitterChanges} st=${minSt}..${maxSt} sh=${minSh}..${maxSh}`,
        );
      }
    };

    const armJitterProbe = (reason: string) => {
      const now = performance.now();
      interactionMutedUntilRef.current = now + INTERACTION_MUTE_MS;
      jitterUntil = now + 800;
      console.log(
        "[tabScroll] mute expand",
        reason,
        `${INTERACTION_MUTE_MS}ms`,
      );
      if (jitterFrame) return;
      jitterStartedAt = now;
      jitterChanges = 0;
      minSt = maxSt = lastProbeSt = elem.scrollTop;
      minSh = maxSh = lastProbeSh = elem.scrollHeight;
      lastProbeCh = elem.clientHeight;
      jitterFrame = requestAnimationFrame(jitterProbe);
    };

    const maybeFollow = (reason: string) => {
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
        console.log(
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
          elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
          programmaticUntilRef.current =
            performance.now() + PROGRAMMATIC_WINDOW_MS;
          console.log(
            "[tabScroll] pin",
            reason,
            `st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} ch=${elem.clientHeight} session=${sessionId?.slice(0, 8)}`,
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
        console.log(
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
        const attr = records.find(
          (record) =>
            record.type === "attributes" &&
            ["data-open", "aria-expanded", "hidden"].includes(
              record.attributeName ?? "",
            ),
        )?.attributeName;
        armJitterProbe(`attr:${attr}`);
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
      console.log(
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
        console.log(
          "[tabScroll] history delta-comp",
          `delta=${delta} st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
        );
      } else {
        elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
        console.log(
          "[tabScroll] session snap (layout)",
          `stBefore=${stBefore} stAfter=${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
        );
      }
    } else {
      elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
      console.log(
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
    console.log(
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
        console.log(
          "[tabScroll] settle snap SKIP (interaction)",
          label,
          `st=${elem.scrollTop} sh=${elem.scrollHeight} ch=${elem.clientHeight}`,
        );
        return;
      }
      const stBefore = elem.scrollTop;
      elem.scrollTo({ top: elem.scrollHeight, behavior: "instant" });
      programmaticUntilRef.current = performance.now() + PROGRAMMATIC_WINDOW_MS;
      console.log(
        "[tabScroll] settle snap",
        label,
        `st ${stBefore}→${elem.scrollTop} sh=${elem.scrollHeight} msgs=${history.length} session=${sessionId?.slice(0, 8)}`,
      );
    };
    const raf = requestAnimationFrame(() => snap("raf"));
    let lastH = elem.scrollHeight;
    const watcher = new ResizeObserver(() => {
      if (elem.scrollHeight > lastH) {
        lastH = elem.scrollHeight;
        // ResizeObserver callbacks run before paint. Pin here synchronously so
        // late markdown/tool-card growth never produces a visible one-frame
        // jump. The padding writer is debounced separately, so this scrollTop
        // write does not recreate the ResizeObserver loop.
        snap("content-grow");
      }
    });
    watcher.observe(elem);
    Array.from(elem.children).forEach((child) => watcher.observe(child));
    const timer = window.setTimeout(() => {
      snap("delayed");
      watcher.disconnect();
    }, 1000);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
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
      console.log(
        "[tabScroll] new-user snap",
        `stBefore=${stBefore} stBeforeRaf=${stBeforeRaf} stAfter=${elem.scrollTop} sh=${elem.scrollHeight} session=${sessionId?.slice(0, 8)}`,
      );
    });
    return () => cancelAnimationFrame(raf);
  }, [numUserMsgs, ref, sessionId]);
};
