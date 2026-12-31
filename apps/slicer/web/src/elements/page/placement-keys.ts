export function plainKey(event: KeyboardEvent) {
  return !event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey;
}

export function takesKeys(event: KeyboardEvent) {
  const target = event.target;
  return target instanceof Element && target.closest("input,textarea,select,[contenteditable],dialog") !== null;
}

export function turnShortcut(page: HTMLElement, event: KeyboardEvent) {
  if (!plainKey(event) || !event.shiftKey || event.repeat || event.key.toLowerCase() !== "r" || takesKeys(event))
    return false;
  const button = page.querySelector<HTMLButtonElement>("[data-reduce-supports]");
  if (!button) return false;
  event.preventDefault();
  button.click();
  return true;
}
