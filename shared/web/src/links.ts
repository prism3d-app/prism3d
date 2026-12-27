/** The link a plain click opens in this window. Undefined leaves the click to the browser. */
export function followedLink(event: MouseEvent) {
  return plainActivation(event) ? ownWindowAnchor(event.target) : undefined;
}

/**
 * Open an address the way a link does, so the release shell can open it in the same page.
 * The app has already decided to leave, so nothing asks about unsaved changes.
 */
export function openLink(href: string, page = document, data: DOMStringMap = {}) {
  const anchor = page.createElement("a");
  anchor.href = href;
  anchor.hidden = true;
  Object.assign(anchor.dataset, data, { discard: "" });
  page.body.append(anchor);
  anchor.click();
  anchor.remove();
}

function plainActivation(event: MouseEvent) {
  const modified = [event.metaKey, event.ctrlKey, event.shiftKey, event.altKey].some(Boolean);
  return !event.defaultPrevented && event.button === 0 && !modified;
}

function ownWindowAnchor(target: EventTarget | null) {
  const anchor = target instanceof Element ? target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute("download")) return undefined;
  return anchor.target && anchor.target !== "_self" ? undefined : anchor;
}
