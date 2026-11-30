/**
 * Startup timing probe for the extension host side.
 * Logs to the Extension Host console with a [bootPerf] prefix.
 */
let start = 0;

export function bootPerfStart(): void {
  start = performance.now();
  console.log("[bootPerf] ===== EXTENSION ACTIVATE START =====");
  console.log("[bootPerf] +0.0ms  ACTIVATE");
}

export function bootPerf(label: string): void {
  if (!start) return;
  const delta = performance.now() - start;
  console.log(`[bootPerf] +${delta.toFixed(1)}ms  ${label}`);
}
