import os from "node:os";
import { defineConfig } from "vitest/config";
import { resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const envWorkers = Number.parseInt(process.env.VITEST_MAX_WORKERS || "", 10);
const maxWorkers = Number.isFinite(envWorkers) && envWorkers > 0
  ? envWorkers
  : Math.max(1, Math.min(4, Math.floor((os.cpus().length || 2) / 2)));

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["**/*.test.js"],
    exclude: ["**/node_modules/**", "**/.claude/**", "**/dist/**"],
    maxConcurrency: 60,
    maxWorkers,
    silent: false,
  },
  resolve: {
    // Use array form so subpath aliases (e.g. "@/lib/db/index.js") resolve correctly.
    alias: [
      { find: /^open-sse\//, replacement: resolve(__dirname, "../open-sse") + "/" },
      { find: "open-sse", replacement: resolve(__dirname, "../open-sse") },
      { find: /^@\//, replacement: resolve(__dirname, "../src") + "/" },
    ],
  },
});
