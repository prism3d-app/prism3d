import { defineConfig } from "@playwright/test";
import proof from "./proof.config";

export default defineConfig({
  ...proof,
  testMatch: ["worker.proof.ts", "comparison.proof.ts"],
  timeout: 150_000,
});
