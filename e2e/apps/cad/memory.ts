import type { Page } from "@playwright/test";

declare global {
  /** Set in the worker that `followMemory` ran in. */
  var engineMemory: WebAssembly.Memory | undefined;
}

/** The engine does not say how much memory it has, so this looks at the program when it starts. */
export function followMemory() {
  const follow = ({ exports }: WebAssembly.Instance) => {
    globalThis.engineMemory = Object.values(exports).find((value) => value instanceof WebAssembly.Memory);
  };
  const { instantiate, instantiateStreaming } = WebAssembly;
  WebAssembly.instantiateStreaming = async (...given) => {
    const started = await instantiateStreaming(...given);
    follow(started.instance);
    return started;
  };
  // Not every server and browser can start it while it loads.
  WebAssembly.instantiate = new Proxy(instantiate, {
    async apply(target, self, given) {
      const started = await Reflect.apply(target, self, given);
      follow("instance" in started ? started.instance : started);
      return started;
    },
  });
}

/** In megabytes. It never gives any back, so this is also the most it has used. */
export async function memoryUsed(page: Page) {
  const [worker] = page.workers();
  const bytes = await worker?.evaluate(() => globalThis.engineMemory?.buffer.byteLength);
  if (!bytes) throw new Error("The engine is not running");
  return bytes / 2 ** 20;
}
