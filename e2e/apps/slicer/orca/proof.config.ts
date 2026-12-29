import { defineConfig } from "@playwright/test";
import { appPort } from "../../selection";

const port = appPort("slicer");
const origin = `http://127.0.0.1:${port}`;
const vite = "../../../../shared/web/node_modules/.bin/vite";

export default defineConfig({
  testMatch: "worker.proof.ts",
  forbidOnly: true,
  workers: 1,
  // Allow navigation and two attempts. Each worker still has its own 60 s deadline.
  timeout: 150_000,
  use: { baseURL: origin, serviceWorkers: "block" },
  webServer: {
    command: `${vite} build && ${vite} preview --port ${port}`,
    cwd: import.meta.dirname,
    url: origin,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
  },
});
