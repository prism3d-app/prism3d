import { defineConfig } from "@playwright/test";

const project = process.env["COMPOSE_PROJECT_NAME"] ?? "";
const standalone = /^prism3d-e2e-orca-workspace-[a-f0-9]{8}$/.test(project);
const workshop = /^prism3d-e2e-orca-workshop-[a-f0-9]{8}$/.test(project);
const port = Number(process.env[standalone ? "PROJECTS_E2E_PORT" : "PRISM3D_E2E_PORT"]);

if ((!standalone && !workshop) || !Number.isInteger(port) || port < 1024 || port > 65535 || port === 8080) {
  throw new Error("Use the disposable Projects or composed Workshop sandbox with a local Orca image.");
}

export default defineConfig({
  testMatch: "slicer-orca.release.ts",
  forbidOnly: true,
  workers: 1,
  timeout: 120_000,
  use: {
    baseURL: `http://localhost:${port}`,
    browserName: "chromium",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
});
