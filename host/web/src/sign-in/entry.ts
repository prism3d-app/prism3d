import "@fontsource-variable/figtree";
import "../../../../shared/web/foundation-tokens.css";
import "../../../../shared/web/appearance-canvas.css";
import "../../../../shared/web/checkbox.css";
import "../../../../shared/web/links.css";
import { startAppearance } from "../../../../shared/web/src/appearance";
import { announceSignOut } from "../sign-out";
import { mountSignIn } from "./mount";
import { signInProduct } from "./product";

const root = document.getElementById("root");
if (!root) throw new Error("Missing sign-in root");
announceSignOut();
startAppearance();
mountSignIn(root, signInProduct(document.documentElement.dataset["product"]));
