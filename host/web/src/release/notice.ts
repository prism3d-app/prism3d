import type { BrowserWarning, WarningActions } from "./browser-session";
import { showBrowserWarning } from "./browser-warning";
import { takeFocus } from "./page";

/** The shell's notices above the page, independent of the owning publication. */
export class ShellNotice {
  #shown: HTMLElement | undefined;
  readonly #browser: HTMLElement;

  constructor(private readonly main: HTMLElement) {
    this.#browser = main.ownerDocument.createElement("section");
    this.#browser.className = "browser-warning";
    this.#browser.hidden = true;
    main.append(this.#browser);
  }

  warning = (warning: BrowserWarning | undefined, actions: WarningActions) => {
    const hadFocus = this.#browser.contains(this.main.ownerDocument.activeElement);
    showBrowserWarning(this.#browser, warning, actions);
    if (!warning && hadFocus) takeFocus(this.main);
  };

  status(text: string) {
    this.#text("status", text);
  }

  unavailable(label: string) {
    const alert = this.#text("alert", `${label} could not load. Reload the page to try again.`);
    alert.dataset["error"] = "publication_unavailable";
  }

  replace(notice: HTMLElement) {
    this.clear();
    this.#shown = notice;
    this.main.prepend(notice);
  }

  clear() {
    this.#shown?.remove();
    this.#shown = undefined;
  }

  #text(role: "alert" | "status", text: string) {
    const notice = this.main.ownerDocument.createElement("p");
    notice.setAttribute("role", role);
    notice.dataset["shellNotice"] = "";
    notice.textContent = text;
    this.replace(notice);
    return notice;
  }
}
