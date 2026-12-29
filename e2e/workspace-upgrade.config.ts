import { setDefaultResultOrder } from "node:dns";
import { defineConfig } from "@playwright/test";
import { upgradeSandbox } from "./workspace-upgrade-sandbox";

// The pinned remote browser forwards localhost to Compose's IPv4-only port.
setDefaultResultOrder("ipv4first");

export default defineConfig({
  testMatch: "workspace-upgrade.browser.ts",
  workers: 1,
  forbidOnly: true,
  timeout: 270_000,
  use: { browserName: "chromium", baseURL: upgradeSandbox().baseURL, trace: "off" },
});
