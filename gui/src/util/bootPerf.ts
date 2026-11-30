/**
 * Startup timing probe for the GUI webview side.
 * Uses performance.now() relative to navigation start so we can see the full
 * chain: HTML parse → JS bundle → store/persist → React render → config ready.
 */
export function bootPerf(label: string): void {
  const t = performance.now();
  console.log(`[guiBoot] +${t.toFixed(1)}ms  ${label}`);
}
