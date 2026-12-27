/** Record each link a click reaches, in place of the browser's own navigation. */
export function openedLinks() {
  const hrefs: (string | null)[] = [];
  const record = (event: Event) => {
    if (!(event.target instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    hrefs.push(event.target.getAttribute("href"));
  };
  window.addEventListener("click", record);
  return { hrefs, [Symbol.dispose]: () => window.removeEventListener("click", record) };
}
