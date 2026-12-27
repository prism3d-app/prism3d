import { expect, type Page } from "@playwright/test";

/** From here on, moving between sections must not load a new page. Returns the check. */
export function samePage(page: Page) {
  const documents: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents.push(request.url());
  });
  return () => expect(documents.splice(0)).toEqual([]);
}
