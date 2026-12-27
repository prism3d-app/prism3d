import { type CDPSession, expect, type Page } from "@playwright/test";

/** What a page can leave running. Chromium counts listeners and nodes; the script below counts the rest. */
interface Remains {
  pages: number;
  listeners: number;
  nodes: number;
  intervals: number;
  timeouts: number;
  connections: number;
  pictures: number;
}

declare global {
  interface Window {
    isolatedVisit: { open(): Promise<void>; leave(): void };
    visitRemains: { left: WeakRef<Element>[]; counts(): Omit<Remains, "listeners" | "nodes"> };
  }
}

/** Count each page's timers, connections and object URLs. Call before opening the document. */
export async function watchVisits(page: Page) {
  await page.addInitScript(() => {
    const intervals = new Set<number>();
    const timeouts = new Set<number>();
    const connections = new Set<EventSource | WebSocket>();
    const pictures = new Set<string>();
    const left: WeakRef<Element>[] = [];

    const { setInterval, clearInterval, setTimeout, clearTimeout } = window;
    window.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const id = setInterval.apply(window, args) as unknown as number;
      intervals.add(id);
      return id;
    }) as typeof setInterval;
    window.setTimeout = ((run: TimerHandler, ...args: unknown[]) => {
      const id = setTimeout.call(
        window,
        (...values: unknown[]) => {
          timeouts.delete(id);
          if (typeof run === "function") run(...values);
        },
        ...(args as [number]),
      ) as unknown as number;
      timeouts.add(id);
      return id;
    }) as typeof setTimeout;
    // Browsers accept either call for either timer.
    window.clearInterval = window.clearTimeout = ((id?: number) => {
      if (id === undefined) return;
      intervals.delete(id);
      timeouts.delete(id);
      clearInterval.call(window, id);
      clearTimeout.call(window, id);
    }) as typeof clearTimeout;

    window.EventSource = class extends EventSource {
      constructor(...args: ConstructorParameters<typeof EventSource>) {
        super(...args);
        connections.add(this);
      }
    };
    window.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        connections.add(this);
      }
    };
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = (value) => {
      const url = createObjectURL.call(URL, value);
      pictures.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      pictures.delete(url);
      revokeObjectURL.call(URL, url);
    };

    window.visitRemains = {
      left,
      counts() {
        // Closed is 2 for an EventSource, and a WebSocket is already closing at 2.
        for (const one of connections) if (one.readyState >= 2) connections.delete(one);
        return {
          pages: left.filter((one) => one.deref()).length,
          intervals: intervals.size,
          timeouts: timeouts.size,
          connections: connections.size,
          pictures: pictures.size,
        };
      },
    };
  });
}

export function leavePage(page: Page) {
  return page.evaluate(() => {
    const placed = document.querySelector("main > *");
    if (placed) window.visitRemains.left.push(new WeakRef(placed));
    window.isolatedVisit.leave();
  });
}

export function openPage(page: Page) {
  return page.evaluate(() => window.isolatedVisit.open());
}

async function remains(page: Page, session: CDPSession): Promise<Remains> {
  await session.send("HeapProfiler.collectGarbage");
  const { jsEventListeners, nodes } = await session.send("Memory.getDOMCounters");
  return { ...(await page.evaluate(() => window.visitRemains.counts())), listeners: jsEventListeners, nodes };
}

/**
 * Open and leave the page already on screen, again and again. The first visits load modules, styles and
 * shared caches that stay. After that, each visit must leave exactly what the one before it left.
 */
export async function expectCleanVisits(page: Page, ready: () => Promise<void>) {
  await ready();
  const session = await page.context().newCDPSession(page);
  const visit = async () => {
    await openPage(page);
    await ready();
    await leavePage(page);
  };
  await leavePage(page);
  await visit();
  await visit();
  // No page that was left may stay in memory, however few.
  const settled = { ...(await remains(page, session)), pages: 0 };
  for (let count = 0; count < 5; count++) await visit();
  await expect
    .poll(async () => grown(settled, await remains(page, session)), { message: "what repeated visits leave behind" })
    .toEqual({});
  await session.detach();
}

function grown(before: Remains, after: Remains) {
  return Object.fromEntries(Object.entries(after).filter(([name, count]) => count > before[name as keyof Remains]));
}

/** After a late answer: the address is still the other section's, and the page is not back. */
export async function expectNoReturn(page: Page, address: string) {
  // Let the page handle the answer. A task runs only after every promise the answer settled.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
  await expect(page).toHaveURL(address);
  await expect(page.locator("main > *")).toHaveCount(0);
}
