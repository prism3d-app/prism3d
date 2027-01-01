import { resolve } from "node:path";

export const hardwareCatalogSource = resolve(import.meta.dirname, "../../shared/web/src/hardware-catalog/catalog.ts");
export const hardwareCatalogAsset = "assets/prism3d-hardware-catalog.js";
