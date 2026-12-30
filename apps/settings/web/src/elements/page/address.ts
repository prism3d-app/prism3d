import type { InstalledApp } from "@prism3d/shared/runtime";
import { followedLink } from "../../../../../../shared/web/src/links";
import { settingsHref } from "../../../../../../shared/web/src/settings";
import { settingsHelp } from "../../../manifest.json";
import { readStoreView, type StoreView } from "../../sections/stores/address";

export const ownerCategories = [
  { id: "printers", label: "Printers", section: "printers-settings" },
  { id: "filament", label: "Filament", section: "filament-settings" },
  { id: "projects", label: "Library", section: "projects-settings" },
  { id: "slicer", label: "Slicer", section: "slicer-settings" },
] as const;
export const categories = [
  { id: "general", label: "General" },
  ...ownerCategories,
  { id: "devices", label: "Devices" },
  { id: "notifications", label: "Notifications" },
  { id: "capture", label: "Capture" },
  { id: "storage", label: "Storage" },
] as const;
export type Category = (typeof categories)[number]["id"];
export type OwnerCategory = (typeof ownerCategories)[number];
export type PersonalView = "your-sign-in" | "signed-in-browsers" | "link-google" | "link-github" | "approve-browser";

interface SettingsAddress {
  readonly category: Category;
  readonly overlays: boolean;
  readonly target: string | undefined;
  readonly stores?: StoreView;
  readonly personal?: PersonalView;
}

export function bindingView(active: Category, enabled: ReadonlySet<Category>) {
  return (
    enabled.has("devices") &&
    (active === "filament" || active === "printers") &&
    new URLSearchParams(window.location.search).get("view") === "devices"
  );
}

// Only whole-page entries are card bookmarks. Descriptions can point to a section instead.
function cardBookmark(hash: string, entries: Readonly<Record<string, string>> = {}) {
  return Object.entries(entries).find(([name, page]) => hash === `#${name}` && !page.includes("#"))?.[0];
}

export function categoryHref(ingressPath: string, category: Category) {
  return settingsHref(ingressPath, category === "general" ? "/settings" : `/settings?category=${category}`);
}

function contributedCard(hash: string, installed: readonly InstalledApp[]) {
  const owner = installed.find(({ help }) => cardBookmark(hash, help?.settingsHelp));
  const category = ownerCategories.find(({ id }) => id === owner?.id)?.id;
  if (!category) return;
  const card = hash.slice(1);
  const overlays = category === "printers" && card.startsWith("overlay-");
  // A one-time browser source can't be reopened. Its recovery action lives on Overlay tokens.
  const target = overlays && card === "overlay-browser-source" ? "overlay-tokens" : card;
  return { category, overlays, target };
}

function personalAddress(url: URL): SettingsAddress | undefined {
  const personal = url.searchParams.get("view");
  if (
    personal !== "your-sign-in" &&
    personal !== "signed-in-browsers" &&
    personal !== "link-google" &&
    personal !== "link-github" &&
    personal !== "approve-browser"
  )
    return;
  const target = personal === "your-sign-in" && url.hash === "#passkeys" ? "passkeys" : personal;
  return { category: "general", overlays: false, target, personal };
}

export function readSettingsAddress(url: URL, installed: readonly InstalledApp[] = []): SettingsAddress {
  const personal = personalAddress(url);
  if (personal) return personal;
  const target = bookmark(url);
  if (!target && url.hash) {
    const card = contributedCard(url.hash, installed);
    if (card) return card;
  }
  // Shared category bookmarks use the category ID. Other shared cards resolve to General.
  const requested = target ?? url.searchParams.get("category");
  const stores = !target && readStoreView(url.searchParams);
  return {
    category: categories.find(({ id }) => id === requested)?.id ?? "general",
    overlays: !target && url.searchParams.get("view") === "overlays",
    target,
    ...(stores && { stores }),
  };
}

function bookmark({ hash, searchParams }: URL) {
  if (
    ["#connected-accounts", "#community-accounts"].includes(hash) ||
    ["community", "prusa"].some((key) => searchParams.has(key))
  ) {
    return "connected-accounts";
  }
  if (hash === "#storage") return "storage";
  return cardBookmark(hash, settingsHelp);
}

/** Capture the original URL first. Back and reload must not replay account notices. */
export function cleanReturn(url: URL) {
  const clean = pairingReturn(url);
  if (bookmark(url) === "connected-accounts") {
    clean.searchParams.set("category", "general");
    clean.hash = "connected-accounts";
  }
  for (const key of ["community", "prusa", "prusa_id"]) clean.searchParams.delete(key);
  return clean;
}

export function pairingReturn(url: URL) {
  const clean = new URL(url);
  if (clean.searchParams.get("view") === "approve-browser") clean.hash = "";
  return clean;
}

export function readPairingCode(personal: PersonalView | undefined, hash: string) {
  return personal === "approve-browser" ? /^#pairing=([A-Z0-9]{4}-[A-Z0-9]{4})$/.exec(hash)?.[1] : undefined;
}

/** Removing a pairing fragment is not a second visit to the approval page. */
export function sameCleanPairingVisit(previous: SettingsAddress, next: SettingsAddress, hash: string) {
  return previous.personal === "approve-browser" && next.personal === previous.personal && hash === "";
}

/** Another app's address is not this page's to read or tidy. */
export function atSettings({ location }: Window, ingressPath: string) {
  return location.pathname.replace(/\/$/, "") === `${ingressPath}/settings`;
}

export function normalizeSettingsAddress(view: Window) {
  const clean = cleanReturn(new URL(view.location.href));
  if (clean.href !== view.location.href) view.history.replaceState(view.history.state, "", clean);
}

export function localSettingsAddress(view: Window, ingressPath: string, href: string) {
  const url = new URL(settingsHref(ingressPath, href), view.location.href);
  return url.origin === view.location.origin && url.pathname === `${ingressPath}/settings` ? url : undefined;
}

export function followSettingsLink(event: MouseEvent, navigate: (href: string) => boolean) {
  const anchor = followedLink(event);
  if (anchor && navigate(anchor.href)) event.preventDefault();
}

export function categoryOfFocus(root: HTMLElement) {
  const focused = root.ownerDocument.activeElement;
  return focused instanceof HTMLAnchorElement && focused.matches(".settings-page-category")
    ? readSettingsAddress(new URL(focused.href)).category
    : undefined;
}

export function focusActiveCategory(root: HTMLElement) {
  if (!root.isConnected) return;
  // A resumed editor may already have returned focus to its opener.
  const active = root.ownerDocument.activeElement;
  if (active && root.contains(active) && !active.closest("[hidden]") && !categoryOfFocus(root)) return;
  root.querySelector<HTMLElement>(".settings-page-category[aria-current]")?.focus();
}

/** Bookmark targets may arrive after an installed contribution finishes loading. */
export function revealBookmark(root: HTMLElement, id: string) {
  const signal = new AbortController();
  const find = new MutationObserver(focus);
  let size: ResizeObserver | undefined;
  function stop() {
    signal.abort();
    find.disconnect();
    size?.disconnect();
  }
  function focus() {
    const target = root.querySelector<HTMLElement>(`#${id}`);
    if (!target || target.closest("[hidden]")) return;
    find.disconnect();
    target.focus({ preventScroll: true });
    const reveal = () => target.scrollIntoView({ block: "start" });
    reveal();
    const columns = target.closest(".settings-page-columns");
    if (columns && typeof ResizeObserver !== "undefined") {
      size = new ResizeObserver(reveal);
      size.observe(columns);
    }
    target.addEventListener("blur", stop, { signal: signal.signal });
  }
  for (const event of ["pointerdown", "wheel", "keydown", "touchstart"]) {
    root.ownerDocument.defaultView?.addEventListener(event, stop, { signal: signal.signal, passive: true });
  }
  find.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  focus();
  return stop;
}
