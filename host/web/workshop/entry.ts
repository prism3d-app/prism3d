import { appPath } from "../src/app-path";
import { initializeRelease, placePublished } from "../src/release/document";
import { releaseRoot, startRelease } from "../src/release/start";

if (appPath() === "/overlay") openOverlay(releaseRoot());
else void startRelease("prism3d");

/** A streaming overlay has its own credential and no shell. */
function openOverlay(root: HTMLElement) {
  document.documentElement.dataset["overlay"] = "";
  initializeRelease();
  void placePublished("printers", "printers-overlay").then(
    (element) => root.append(element),
    () => {
      const message = document.createElement("p");
      message.setAttribute("role", "alert");
      message.textContent = "Streaming overlay could not load. Reload the page to try again.";
      root.append(message);
    },
  );
}
