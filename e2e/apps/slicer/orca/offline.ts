import { test as base, expect, type Page, type Request } from "@playwright/test";

const loaded = new WeakSet<Page>();

function local(request: Request, origin: string | undefined) {
  const url = new URL(request.url());
  if (request.method() !== "GET" || request.postDataBuffer() || url.origin !== origin) return false;
  // Chromium reports inline worker startup as a blob GET.
  if (url.protocol === "blob:") return true;
  if (loaded.has(request.frame().page())) return false;
  if (url.pathname === "/") return !url.search || url.search === "?isolated";
  return !url.search && /^\/assets\/index-[\w-]+\.(js|css)$/.test(url.pathname);
}

export const offline = base.extend({
  context: async ({ context, baseURL }, use) => {
    const unexpected: string[] = [];
    context.on("request", (request) => {
      if (!local(request, baseURL)) unexpected.push(`${request.method()} ${request.url()}`);
    });
    context.on("page", (page) => page.on("websocket", (socket) => unexpected.push(socket.url())));
    context.on("console", (message) => {
      if (/Content Security Policy|connect-src/i.test(message.text())) unexpected.push(message.text());
    });
    await use(context);
    expect(unexpected).toEqual([]);
  },
});

export async function openOffline(page: Page, isolated = false) {
  await page.goto(isolated ? "/?isolated" : "/");
  await expect(page.locator("output")).toHaveText("Choose a model");
  loaded.add(page);
  await page.context().setOffline(true);
}
