import type { Product } from "./product";
import { defineSignIn } from "./sign-in";

/** Replace the server fallback only after the shared sign-in module has loaded. */
export function mountSignIn(root: HTMLElement, product: Product = "workshop") {
  defineSignIn();
  const page = root.ownerDocument.createElement("prism3d-sign-in");
  page.setAttribute("product", product);
  root.replaceChildren(page);
  return page;
}
