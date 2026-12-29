import { defineConfig } from "@playwright/test";
import proof from "./proof.config";

const server = proof.webServer;
if (!server || Array.isArray(server)) throw new Error("Expected the local proof server");
const project = process.env["COMPOSE_PROJECT_NAME"] ?? "";
if (!/^prism3d-e2e-orca-browser-[a-f0-9]{8}$/.test(project) || !process.env["PW_TEST_CONNECT_WS_ENDPOINT"]) {
  throw new Error("Run through tools.e2e.sandbox orca-browser");
}
const browsers = ["chromium", "firefox", "webkit"] as const;
export default defineConfig({
  ...proof,
  testMatch: "measurements.proof.ts",
  projects: browsers.map((browserName) => ({
    name: browserName,
    use: { browserName },
    // Run the compatibility pair on all three, the sizing and failure
    // scenarios once on the same Chromium used by the stock proof.
    grep: browserName === "chromium" ? /.*/ : /serial worker/,
  })),
  webServer: { ...server, env: { PRISM3D_ORCA_MEASURE: process.env["PRISM3D_ORCA_FINE"] === "1" ? "fine" : "stock" } },
  // Allow three fresh workers and navigation. The fixture's own 60s
  // deadline remains in force independently for each attempt.
  timeout: 240_000,
});
