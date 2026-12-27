interface Entry {
  readonly key: string;
  readonly url: string;
  readonly state: unknown;
}

/** The browser's history entries and Navigation API, which the test DOM does not have. */
export class TestHistory extends EventTarget {
  #entries: Entry[] = [{ key: "0", url: location.href, state: null }];
  #at = 0;
  readonly #push = window.history.pushState;
  readonly #replace = window.history.replaceState;

  constructor() {
    super();
    window.history.pushState = (state, unused, url) => {
      this.#replace.call(window.history, state, unused, url);
      this.#entries = [...this.#entries.slice(0, ++this.#at), this.#entry(state, crypto.randomUUID())];
      this.#changed("push");
    };
    window.history.replaceState = (state, unused, url) => {
      this.#replace.call(window.history, state, unused, url);
      this.#entries[this.#at] = this.#entry(state, this.currentEntry?.key ?? "");
      this.#changed("replace");
    };
    Object.defineProperty(window, "navigation", { configurable: true, value: this });
  }

  get currentEntry() {
    return this.#entries[this.#at] ?? null;
  }

  get paths() {
    return this.#entries.map(({ url }) => new URL(url).pathname);
  }

  go(by: number) {
    this.#traverse(this.#at + by);
  }

  traverseTo(key: string) {
    this.#traverse(this.#entries.findIndex((entry) => entry.key === key));
  }

  remove() {
    window.history.pushState = this.#push;
    window.history.replaceState = this.#replace;
    Reflect.deleteProperty(window, "navigation");
  }

  #entry(state: unknown, key: string): Entry {
    return { key, url: location.href, state };
  }

  #traverse(to: number) {
    const entry = this.#entries[to];
    if (!entry) throw new Error("No such history entry");
    this.#at = to;
    this.#replace.call(window.history, entry.state, "", entry.url);
    this.#changed("traverse");
    window.dispatchEvent(new PopStateEvent("popstate", { state: entry.state }));
  }

  #changed(navigationType: string) {
    this.dispatchEvent(Object.assign(new Event("currententrychange"), { navigationType }));
  }
}
