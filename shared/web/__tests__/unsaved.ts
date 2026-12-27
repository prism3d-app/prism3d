/** Whether the page would have the release shell ask before leaving it. */
export const asksToLeave = (page: ParentNode = document) => page.querySelector("[data-unsaved]") !== null;
