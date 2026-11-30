import { createServer } from "vite";
import { writeFileSync } from "node:fs";

try {
  const s = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  const r = await s.transformRequest("/src/main.tsx");
  writeFileSync(
    "H:/tmp/vite-check.txt",
    "transform_ok=" + !!(r && r.code) +
    " has_useMemoCache=" + (r ? r.code.includes("useMemoCache") : false) +
    " len=" + (r ? r.code.length : 0)
  );
  await s.close();
} catch (e) {
  writeFileSync("H:/tmp/vite-check.txt", "FAIL: " + (e?.stack || e));
}
