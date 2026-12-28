import { appPath } from "../app-path";
import type { ReleaseManifest } from "../release-manifest";
import { releasePath, returnsTo } from "./routes";

/**
 * The last page of each sidebar destination in this document. It keeps addresses only, never a page or its form.
 * A new document starts empty, so signing in again or switching profile returns nobody to another person's page.
 */
export class LastPages {
  readonly #addresses = new Map<string, string>();

  constructor(
    private readonly manifest: ReleaseManifest,
    signal: AbortSignal,
    private readonly admitted: () => boolean,
  ) {
    // Catch in-app history updates, including visits that lead into a form before leaving the destination.
    const history = (window as { navigation?: EventTarget }).navigation;
    history?.addEventListener("currententrychange", this.#moved, { signal });
  }

  /** The address the page shows now belongs to its destination, if that returns to it. */
  remember() {
    if (!this.admitted()) return;
    const { pathname, search, hash } = location;
    const page = returnsTo(this.manifest, appPath(), search);
    if (page) this.#addresses.set(page.path, pathname + page.search + hash);
  }

  /** Where the person left the destination this link opens. The open destination's own link goes to its start page. */
  of(link: HTMLAnchorElement, current: string | undefined) {
    if (!("destination" in link.dataset)) return undefined;
    const destination = releasePath(new URL(link.href));
    const address = destination && destination !== current ? this.#addresses.get(destination) : undefined;
    return address === undefined ? undefined : new URL(address, location.href);
  }

  forget() {
    this.#addresses.clear();
  }

  /** Back and Forward count once the person has left. The prompt about unsaved changes may still keep them here. */
  #moved = (event: Event) => {
    if ("navigationType" in event && event.navigationType !== "traverse") this.remember();
  };
}

const personActs = ["pointerdown", "keydown"] as const;

/**
 * Runs `gone` once the page says its record is gone, before the person does anything with it. While access is not
 * `verified` it waits: the page comes back into `content` once it is, which looks again. Returns what ends it.
 */
export function whenMissing(content: HTMLElement, verified: () => boolean, gone: () => void) {
  const watch = new AbortController();
  const { signal } = watch;
  const address = location.href;
  const page = content.ownerDocument;
  const changes = new MutationObserver(() => {
    if (location.href !== address) return watch.abort();
    if (!verified() || !content.querySelector("[data-missing]")) return;
    watch.abort();
    gone();
  });
  signal.addEventListener("abort", () => changes.disconnect());
  for (const act of personActs) page.addEventListener(act, () => watch.abort(), { capture: true, signal });
  changes.observe(content, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-missing"] });
  return () => watch.abort();
}
