// Happy DOM can exercise controller events; Chromium covers the actual native top layer.
export function stubMenu(trigger: HTMLElement) {
  const menu = trigger.nextElementSibling;
  if (!(menu instanceof HTMLElement)) throw new Error("Missing row menu");
  const set = (newState: string) => menu.dispatchEvent(Object.assign(new Event("beforetoggle"), { newState }));
  Object.defineProperties(menu, {
    showPopover: { configurable: true, value: () => set("open") },
    hidePopover: { configurable: true, value: () => set("closed") },
  });
  return menu;
}
