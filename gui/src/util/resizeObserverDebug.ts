/**
 * Diagnostics for the native "ResizeObserver loop completed with undelivered
 * notifications." warning flooding the webview console.
 *
 * Chromium emits that line from native code with NO JS stack, and in this
 * Electron runtime it does NOT dispatch a global `error` event either, so a
 * plain console dump or window.onerror hook cannot tell which observer is
 * looping. This module instruments every ResizeObserver created in the GUI:
 *   - remembers the construction stack (the exact call site in our source)
 *   - tracks the observed targets (tag / id / first classes)
 *   - wraps each callback to keep a ring buffer of recent invocations
 *   - primary trigger: callback-storm detection — an observer firing every
 *     frame is the JS-visible signature of the same loop; when one fires
 *     STORM_PER_OBSERVER times within STORM_WINDOW_MS (or the global rate
 *     exceeds STORM_GLOBAL), it prints the active observers (creation stacks)
 *     + recent callback trace, throttled so the flood cannot stall the webview
 *   - secondary trigger: global `error` event carrying a ResizeObserver loop
 *     message, for Chromium builds that do dispatch it.
 *
 * Manual dump from DevTools: `__dumpResizeObservers()`.
 */

type ObserverInfo = {
  id: number;
  ctorStack: string;
  targets: Element[];
  active: boolean;
};

type RecentCallback = {
  at: number;
  observerId: number;
  target: string;
  ctorStack: string;
};

const RECENT_MAX = 16;
/** At most one full report per second — the warning can fire every frame. */
const REPORT_MIN_INTERVAL_MS = 1000;

// Storm detection: in this Electron/Chromium the native warning is printed by
// Blink straight to the console and does NOT dispatch a JS ErrorEvent, so the
// window "error" listener never fires. The reliable signature of the same loop
// is an observer callback storm (delivered every frame), which we can see from
// inside the wrapped callbacks.
const STORM_WINDOW_MS = 1000;
// High enough that a normal 0.25s CSS transition (~15 frames) does not trip
// it, low enough that a per-frame loop (60 callbacks/s) crosses it in ~0.4s.
const STORM_PER_OBSERVER = 24;
const STORM_GLOBAL = 45;

function describeElement(el: Element | undefined | null): string {
  if (!el) return "(unknown)";
  const id = el.id ? `#${el.id}` : "";
  const cls =
    typeof el.className === "string"
      ? "." + el.className.split(/\s+/).filter(Boolean).slice(0, 3).join(".")
      : "";
  return `<${el.tagName.toLowerCase()}${id}${cls.length > 1 ? cls : ""}>`;
}

function installResizeObserverDebug(): void {
  const NativeRO = (window as any).ResizeObserver as
    | (typeof ResizeObserver & { __patchedByDebug?: boolean })
    | undefined;
  if (!NativeRO || NativeRO.__patchedByDebug) return;
  NativeRO.__patchedByDebug = true;

  let seq = 0;
  const infos = new WeakMap<ResizeObserver, ObserverInfo>();
  const activeInfos = new Set<ObserverInfo>();
  const recent: RecentCallback[] = [];
  const stormByObserver = new Map<number, number[]>();
  const globalTs: number[] = [];

  const Patched = function ResizeObserver(
    this: unknown,
    callback: ResizeObserverCallback,
  ): ResizeObserver {
    // Capture the call site (file:line of `new ResizeObserver(...)`).
    const ctorStack =
      new Error("ResizeObserver constructed").stack ?? "(no stack)";
    const info: ObserverInfo = {
      id: ++seq,
      ctorStack,
      targets: [],
      active: true,
    };
    const wrapped: ResizeObserverCallback = (entries, observer) => {
      const now = performance.now();
      recent.push({
        at: now,
        observerId: info.id,
        target: describeElement(entries[0]?.target ?? info.targets[0]),
        ctorStack,
      });
      if (recent.length > RECENT_MAX) recent.shift();

      // Storm detection (see STORM_* comment above).
      const ownTs = stormByObserver.get(info.id) ?? [];
      ownTs.push(now);
      while (ownTs.length && now - ownTs[0] > STORM_WINDOW_MS) ownTs.shift();
      stormByObserver.set(info.id, ownTs);
      globalTs.push(now);
      while (globalTs.length && now - globalTs[0] > STORM_WINDOW_MS) {
        globalTs.shift();
      }
      if (
        ownTs.length >= STORM_PER_OBSERVER ||
        globalTs.length >= STORM_GLOBAL
      ) {
        let hottestId = info.id;
        let hottestHits = ownTs.length;
        for (const [id, arr] of stormByObserver) {
          if (arr.length > hottestHits) {
            hottestId = id;
            hottestHits = arr.length;
          }
        }
        report(
          "callback storm (heuristic: native warning has no JS ErrorEvent in this runtime)",
          `observer#${info.id} fired ${ownTs.length} callbacks within ${STORM_WINDOW_MS}ms (global ${globalTs.length} in window)`,
          { culpritId: hottestId, culpritHits: hottestHits },
        );
      }
      callback(entries, observer);
    };
    const real = new NativeRO(wrapped);
    infos.set(real, info);
    activeInfos.add(info);
    return real;
  } as unknown as typeof ResizeObserver & { __patchedByDebug?: boolean };
  // Keep `x instanceof ResizeObserver` working for instances created through
  // the wrapper (the returned object is a NativeRO instance).
  (Patched as any).prototype = NativeRO.prototype;

  // Patch the shared prototype so observe/unobserve/disconnect keep our
  // target bookkeeping in sync.
  const proto = NativeRO.prototype as any;
  const origObserve = proto.observe;
  const origUnobserve = proto.unobserve;
  const origDisconnect = proto.disconnect;
  proto.observe = function (target: Element, options?: ResizeObserverOptions) {
    const info = infos.get(this);
    if (info) {
      if (!info.targets.includes(target)) info.targets.push(target);
      info.active = true;
      activeInfos.add(info);
    }
    return origObserve.call(this, target, options);
  };
  proto.unobserve = function (target: Element) {
    const info = infos.get(this);
    if (info) {
      info.targets = info.targets.filter((t) => t !== target);
      if (info.targets.length === 0) {
        info.active = false;
        activeInfos.delete(info);
      }
    }
    return origUnobserve.call(this, target);
  };
  proto.disconnect = function () {
    const info = infos.get(this);
    if (info) {
      info.targets = [];
      info.active = false;
      activeInfos.delete(info);
    }
    return origDisconnect.call(this);
  };

  (window as any).ResizeObserver = Patched;

  let lastReportAt = 0;
  let totalHits = 0;
  let suppressed = 0;

  const report = (
    source: string,
    message: string,
    opts?: {
      errorStack?: string;
      culpritId?: number;
      culpritHits?: number;
    },
  ) => {
    totalHits++;
    const now = performance.now();
    if (now - lastReportAt < REPORT_MIN_INTERVAL_MS) {
      suppressed++;
      return;
    }
    lastReportAt = now;
    const suppressedNote =
      suppressed > 0 ? ` (suppressed ${suppressed} since last)` : "";
    suppressed = 0;

    const active = Array.from(activeInfos);
    const consoleApi = console as unknown as {
      groupCollapsed?: (...args: unknown[]) => void;
      groupEnd?: () => void;
    };
    console.warn(
      `[RO-LOOP] ResizeObserver loop report #${totalHits}${suppressedNote} — active observers: ${active.length}`,
    );
    consoleApi.groupCollapsed?.(
      `[RO-LOOP] full trace (ctor stacks + recent callbacks)`,
    );
    console.warn(`[RO-LOOP] source=${source}`);
    console.warn(`[RO-LOOP] message=${message}`);
    if (opts?.errorStack) {
      console.warn(`[RO-LOOP] error.stack:\n${opts.errorStack}`);
    }

    for (const info of active) {
      console.warn(
        `[RO-LOOP] observer#${info.id} targets=${info.targets.map(describeElement).join(", ") || "(none)"}`,
      );
      console.warn(
        `[RO-LOOP] observer#${info.id} created at:\n${info.ctorStack}`,
      );
    }

    // Group recent callbacks per observer so the hottest one stands out.
    const hits = new Map<number, number>();
    for (const r of recent)
      hits.set(r.observerId, (hits.get(r.observerId) ?? 0) + 1);

    console.warn(
      `[RO-LOOP] recent callbacks (last ${recent.length}, oldest → newest):`,
    );
    recent.forEach((r, i) => {
      const h = hits.get(r.observerId) ?? 0;
      console.warn(
        `[RO-LOOP]   #${i} t=${Math.round(r.at)}ms observer#${r.observerId} (×${h} in window) target=${r.target}`,
      );
    });

    // Likely culprit: explicit storm culprit if provided, else the observer
    // that fired most often in the recent window.
    let culpritId = opts?.culpritId;
    let culpritHits = opts?.culpritHits;
    if (culpritId == null) {
      const ranked = Array.from(hits.entries()).sort((a, b) => b[1] - a[1]);
      culpritId = ranked[0]?.[0];
      culpritHits = ranked[0]?.[1];
    }
    if (culpritId != null) {
      const winInfo = active.find((i) => i.id === culpritId);
      const ctorStack =
        winInfo?.ctorStack ??
        recent.find((r) => r.observerId === culpritId)?.ctorStack;
      console.warn(
        `[RO-LOOP] likely culprit: observer#${culpritId} (${culpritHits ?? "?"} callbacks in ${STORM_WINDOW_MS}ms window) targets=${winInfo?.targets.map(describeElement).join(", ") ?? "(unknown)"}`,
      );
      if (ctorStack) {
        console.warn(`[RO-LOOP] likely culprit created at:\n${ctorStack}`);
      }
    }
    consoleApi.groupEnd?.();
  };

  // Some Chromium builds dispatch the loop warning as a global ErrorEvent;
  // this runtime does not (verified: hook installed, warning printed, no
  // report), which is why callback-storm detection above is the primary path.
  window.addEventListener(
    "error",
    (ev) => {
      const e = ev as ErrorEvent;
      const msg = `${e.message ?? ""} ${e.error?.message ?? ""} ${e.error?.name ?? ""}`;
      if (!/resizeobserver/i.test(msg)) return;
      report("window error event", msg.trim(), {
        errorStack: e.error?.stack,
      });
    },
    true,
  );

  // Manual dump for DevTools: `__dumpResizeObservers()`.
  (window as any).__dumpResizeObservers = () => {
    const active = Array.from(activeInfos);
    for (const info of active) {
      console.warn(
        `[RO-LOOP] manual dump observer#${info.id} targets=${info.targets.map(describeElement).join(", ") || "(none)"}\n${info.ctorStack}`,
      );
    }
    return active.length;
  };

  console.info(
    "[RO-LOOP] ResizeObserver debug hook installed (stacks + callback trace on loop warnings)",
  );
}

installResizeObserverDebug();
