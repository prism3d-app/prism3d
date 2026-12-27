import iconUrl from "../../../shared/web/favicon.svg";
import { appHref } from "../src/app-path";
import { startRelease } from "../src/release/start";

const icon = document.getElementById("icon");
if (icon instanceof HTMLLinkElement) icon.href = appHref(iconUrl);
void startRelease(document.documentElement.dataset["filamentHost"] === "bundled" ? "prism3d" : "filament");
