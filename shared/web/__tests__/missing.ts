/** Whether the page tells the release shell that its record is gone. */
export const saysMissing = (page: ParentNode = document) => page.querySelector("[data-missing]") !== null;
