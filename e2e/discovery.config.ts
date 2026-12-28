import { defineConfig } from "@playwright/test";
import { required } from "./required";

const project = process.env["COMPOSE_PROJECT_NAME"] ?? "";
if (!/^prism3d-e2e-discovery-[a-f0-9]{8}$/.test(project)) {
  throw new Error("Use the disposable discovery sandbox");
}

export default defineConfig({
  testMatch: "discovery.browser.ts",
  forbidOnly: true,
  use: {
    baseURL: `http://127.0.0.1:${required(process.env["PRISM3D_DISCOVERY_PORT"], "the disposable discovery port")}`,
  },
});
