import { defineConfig } from "vite";
import { elementApp } from "../../../shared/web/app.config.ts";
import { withCadKernel } from "../../../shared/web/cad.config.ts";
import manifest from "./manifest.json" with { type: "json" };

export default defineConfig(withCadKernel(elementApp(import.meta.dirname, manifest)));
