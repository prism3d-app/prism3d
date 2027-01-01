import { setDefaultResultOrder } from "node:dns";
import { defineConfig } from "@playwright/test";
import workshop from "./playwright.config";

// Playwright forwards localhost from the browser container to Compose's IPv4-only port.
setDefaultResultOrder("ipv4first");

// Run alone in a fresh bundled sandbox, never alongside other tests' workshop data.
export default defineConfig(workshop, {
  testMatch: "site.capture.ts",
  outputDir: "test-results/screenshots",
  workers: 1,
  forbidOnly: true,
  timeout: 180_000,
  use: {
    actionTimeout: 15_000,
    colorScheme: "light",
    locale: "en-US",
    timezoneId: "UTC",
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    trace: "off",
  },
});
