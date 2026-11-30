/**
 * Lightweight timing probe for tab switches. Enabled via the `tabPerf` prefix
 * in DevTools console. All marks share one switch epoch so you can see the
 * full chain from click → dispatch → render → first message mount.
 */
type Mark = { label: string; t: number };

let epoch = 0;
let marks: Mark[] = [];
let sessionLabel = "";

export function tabPerfStart(sessionId: string): void {
  epoch += 1;
  marks = [];
  sessionLabel = sessionId;
  const t = performance.now();
  marks.push({ label: "CLICK", t });
  console.log(`[tabPerf] ===== switch #${epoch} → ${sessionId} =====`);
  console.log(`[tabPerf] +0.0ms  CLICK`);
}

export function tabPerf(label: string): void {
  if (!marks.length) return;
  const t = performance.now();
  const delta = t - marks[0].t;
  const prev = marks[marks.length - 1];
  marks.push({ label, t });
  console.log(
    `[tabPerf] +${delta.toFixed(1)}ms  ${label}  (Δ${(t - prev.t).toFixed(1)}ms)`,
  );
}

export function tabPerfEnd(label = "PAINT"): void {
  if (!marks.length) return;
  tabPerf(label);
  console.log(`[tabPerf] ===== end switch #${epoch} (${sessionLabel}) =====`);
  // Stop attributing later renders of this session to the switch. Otherwise a
  // streaming/selector update 300ms later appends to the same epoch and makes
  // the timeline look like time ran backwards.
  marks = [];
}
