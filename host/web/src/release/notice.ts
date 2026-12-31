import { appPath, isIngress, loginPath } from "../app-path";
import type { FailureStatus } from "../release-access";
import { showAccessFailure } from "./access-failure";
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

  leavingAccess() {
    if (isIngress()) return;
    const notice = this.#text("status", "Sign in again to return to the workshop. ");
    const link = this.main.ownerDocument.createElement("a");
    link.setAttribute("href", `${loginPath(appPath() + location.search)}&stay=1`);
    link.textContent = "Sign in";
    notice.append(link);
  }

  failure(status: FailureStatus, retry: () => void, ingress: boolean) {
    const message = this.main.ownerDocument.createElement("div");
    this.replace(message);
    showAccessFailure(message, status, retry, ingress);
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
