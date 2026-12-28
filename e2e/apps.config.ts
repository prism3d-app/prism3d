import { defineConfig } from "@playwright/test";
import { appPorts, browserApp } from "./apps/selection";
import productionBareHost from "./bare-host.production.config";

/** CAD needs more of a browser than the other apps do, so its tests run in each one it supports. */
const everyBrowser = [
  { name: "chromium" },
  { name: "firefox", use: { browserName: "firefox" }, grepInvert: /@chromium/ },
  { name: "webkit", use: { browserName: "webkit" }, grepInvert: /@chromium/ },
] as const;

function isolatedApp(selection: string | undefined) {
  const app = browserApp(selection);
  const origin = `http://127.0.0.1:${appPorts[app]}`;
  return defineConfig({
    testDir: `./apps/${app}`,
    testMatch: "*.browser.ts",
    forbidOnly: true,
    use: { baseURL: origin },
    ...(app === "cad" && { projects: [...everyBrowser] }),
    webServer: {
      command: "bun run apps/host.ts",
      url: `${origin}/.isolated-ready`,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
  });
}

const selection = process.env["PRISM3D_BROWSER_APP"];
export default selection === "production" ? productionBareHost : isolatedApp(selection);
