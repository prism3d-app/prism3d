import { followedLink, openLink } from "../../../../shared/web/src/links";
import { leaving } from "../../../../shared/web/src/unsaved";
import { LeavePrompt } from "./leave-prompt";
import { takeFocus } from "./page";

/** The Navigation API, which TypeScript does not declare yet. Browsers without it do not ask on Back and Forward. */
interface HistoryEntries extends EventTarget {
  readonly currentEntry: Pick<NavigationHistoryEntry, "key" | "url"> | null;
  traverseTo(key: string): { readonly committed: Promise<unknown>; readonly finished: Promise<unknown> };
}

const historyEntries = (view: Window) => (view as { navigation?: HistoryEntries }).navigation;

const withoutHash = ({ origin, pathname, search }: URL | Location) => origin + pathname + search;

/** Whether a link leads to a place in the open page. The browser scrolls there and the page stays open. */
export const withinPage = (link: URL) => link.hash !== "" && withoutHash(link) === withoutHash(location);

/**
 * Asks before the person leaves an editor that marks itself `data-unsaved`. It hears each move before any page does,
 * so a page never starts to leave. A link marked `data-discard` is the editor's own way to give up its changes.
 */
export class UnsavedChanges {
  readonly #prompt: LeavePrompt;
  readonly #history = historyEntries(window);
  /** The history entry of the open page. The browser has already moved on when Back asks. */
  #shown = this.#history?.currentEntry;
  /** Asks once the browser is back at the open page. */
  #returning: (() => void) | undefined;
  /** The decision to leave holds until the person does something else, so that a new document does not ask again. */
  #leaving = false;

  constructor(
    private readonly main: HTMLElement,
    root: HTMLElement,
    signal: AbortSignal,
  ) {
    this.#prompt = new LeavePrompt(root, () => {
      // The menu that held the link has closed.
      if (document.activeElement === document.body) takeFocus(this.main);
    });
    const first = { capture: true, signal };
    document.addEventListener("click", this.#click, first);
    document.addEventListener("input", this.#edited, first);
    window.addEventListener("popstate", this.#traversed, first);
    window.addEventListener("beforeunload", this.#unload, { signal });
    window.addEventListener(leaving, this.#leave, { signal });
    this.#history?.addEventListener("currententrychange", this.#moved, { signal });
  }

  /** Access ended, or the page is gone. There is nothing left to ask about. */
  close() {
    this.#returning = undefined;
    this.#prompt.close();
  }

  get #asks() {
    return !this.#leaving && this.main.querySelector("[data-unsaved]") !== null;
  }

  #leave = () => {
    this.#leaving = true;
  };

  #edited = () => {
    this.#leaving = false;
  };

  #click = (event: MouseEvent) => {
    this.#leaving = false;
    const link = followedLink(event);
    if (!link?.protocol.startsWith("http") || withinPage(new URL(link.href))) return;
    if ("discard" in link.dataset) return this.#leave();
    if (!this.#asks) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    this.#prompt.ask(() => follow(link));
  };

  #moved = (event: Event) => {
    if ("navigationType" in event && event.navigationType === "traverse") return;
    this.#shown = this.#history?.currentEntry;
  };

  #traversed = (event: Event) => {
    const history = this.#history;
    const shown = this.#shown;
    const to = history?.currentEntry;
    if (!history || !shown || !to) return;
    const asking = this.#returning;
    if (asking && to.key === shown.key) {
      event.stopImmediatePropagation();
      this.#returning = undefined;
      asking();
    } else if (this.#asks && !scrolled(to.url, shown.url)) {
      event.stopImmediatePropagation();
      this.#returning = () =>
        this.#prompt.ask(() => {
          this.#leave();
          history.traverseTo(to.key);
        });
      history.traverseTo(shown.key);
    } else {
      this.#shown = to;
    }
  };

  #unload = (event: BeforeUnloadEvent) => {
    if (this.#asks) event.preventDefault();
  };
}

/** Entries with the very same address can still show different content, such as a form over its list. */
function scrolled(to: string | null, from: string | null) {
  if (to === null || from === null || to === from) return false;
  return withoutHash(new URL(to)) === withoutHash(new URL(from));
}

/** The phone menu may have closed and taken its link away. */
function follow(link: HTMLAnchorElement) {
  if (!link.isConnected) return openLink(link.href, document, link.dataset);
  link.dataset["discard"] = "";
  link.click();
  delete link.dataset["discard"];
}
