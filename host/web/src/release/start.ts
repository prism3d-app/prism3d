import "@fontsource-variable/figtree";
import "../../../../shared/web/foundation-tokens.css";
import { startAppearance } from "../../../../shared/web/src/appearance";
import type { Product } from "../frame/frame";
import { initializeRelease } from "./document";
import { openRelease } from "./shell";
import "./styles.css";

function releaseRoot() {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing release root");
  return root;
}

/** Protected documents only. Sign-in and the isolated OBS renderer have their own entries. */
export async function startRelease(product: Product) {
  startAppearance();
  initializeRelease();
  return openRelease(releaseRoot(), product);
}
