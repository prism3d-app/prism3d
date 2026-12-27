const personScrolls = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/** Where each address was scrolled to. A section that comes back is built again, so the browser cannot restore it. */
export class ScrollMemory {
  readonly #positions = new Map<string, number>();
  #restoring: AbortController | undefined;

  constructor(
    private readonly view: Window,
    private readonly content: HTMLElement,
    signal: AbortSignal,
  ) {
    view.addEventListener("scroll", this.#record, { passive: true, signal });
    signal.addEventListener("abort", () => this.#restoring?.abort());
  }

  /** Read it before the content changes: a shorter page scrolls by itself. */
  at({ pathname, search }: URL | Location) {
    return this.#positions.get(pathname + search) ?? 0;
  }

  /** Wait until the content is long enough. The person's own scrolling comes first. */
  restore(top: number) {
    this.#restoring?.abort();
    this.view.scrollTo(0, 0);
    if (top === 0) return;
    const restoring = new AbortController();
    const { signal } = restoring;
    this.#restoring = restoring;
    const stop = () => restoring.abort();
    for (const event of personScrolls) this.view.addEventListener(event, stop, { passive: true, signal });
    const sized = new ResizeObserver(() => {
      const root = this.content.ownerDocument.documentElement;
      if (root.scrollHeight - this.view.innerHeight < top) return;
      stop();
      this.view.scrollTo(0, top);
    });
    signal.addEventListener("abort", () => sized.disconnect());
    sized.observe(this.content);
  }

  #record = () => {
    const { pathname, search } = this.view.location;
    this.#positions.set(pathname + search, this.view.scrollY);
  };
}
