import "@fontsource-variable/figtree";
import "../../../../shared/web/foundation-tokens.css";
import { startAppearance } from "../../../../shared/web/src/appearance";
import { appPath, isIngress } from "../app-path";
import type { Product } from "../frame/frame";
import { mountSignIn } from "../sign-in/mount";
import { initializeRelease } from "./document";
import { openRelease } from "./shell";
import "./styles.css";

export function releaseRoot() {
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing release root");
  return root;
}

/** Every release document starts here. It differs only in its product and installed apps. Resolves to what ends it. */
export async function startRelease(product: Product) {
  startAppearance();
  initializeRelease();
  if (isIngress() || appPath() !== "/login") return openRelease(releaseRoot(), product);
  mountSignIn(releaseRoot(), product === "filament" ? "filament" : "workshop");
  return undefined;
}
