import { expect, type Page } from "@playwright/test";

// Hold just the first message so the probe runs before the real synchronous
// engine startup. Never try to consume the machine's available RAM.
export async function refuseGrowth(page: Page) {
  const created = page.waitForEvent("worker");
  const release = await page.evaluateHandle(() => {
    const Original = window.Worker;
    let send: (() => void) | undefined;
    window.Worker = class extends Original {
      override postMessage(value: unknown) {
        send = () => super.postMessage(value);
      }
    };
    document.querySelector<HTMLButtonElement>("#slice")?.click();
    window.Worker = Original;
    if (!send) throw new Error("No engine input");
    return send;
  });
  const worker = await created;
  const closed = worker.waitForEvent("close");
  await worker.evaluate(() => {
    WebAssembly.Instance = class extends WebAssembly.Instance {
      constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
        super(module, imports);
        const memory = Object.values(this.exports).find((value) => value instanceof WebAssembly.Memory);
        if (!memory) throw new Error("Missing engine memory");
        try {
          // 4,096 initial pages + 4,097 would exceed the maximum by one.
          memory.grow(4097);
        } catch (error) {
          if (error instanceof RangeError) console.info(memory.buffer.byteLength);
          throw error;
        }
      }
    };
  });
  const refusal = page.waitForEvent("console", (message) => message.type() === "info");
  await release.evaluate((send) => send());
  await release.dispose();
  expect(Number((await refusal).text())).toBe(256 * 1024 * 1024);
  await closed;
}
