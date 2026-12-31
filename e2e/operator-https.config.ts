import { defineConfig } from "@playwright/test";

export default defineConfig({ testMatch: "operator-https.ts", workers: 1 });
