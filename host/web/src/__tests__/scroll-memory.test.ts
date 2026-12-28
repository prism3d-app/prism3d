import { afterEach, expect, spyOn, test } from "bun:test";
import { ScrollMemory } from "../release/scroll-memory";

const original = window.ResizeObserver;
let visit = new AbortController();

afterEach(() => {
  visit.abort();
  visit = new AbortController();
  window.ResizeObserver = original;
  globalThis.ResizeObserver = original;
});

function fixture(admitted = () => true) {
  const observed = new Set<() => void>();
  class Observer {
    constructor(private readonly changed: () => void) {}
    observe() {
      observed.add(this.changed);
    }
    disconnect() {
      observed.delete(this.changed);
    }
  }
  Object.assign(globalThis, { ResizeObserver: Observer });
  const height = { value: 0 };
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, get: () => height.value });
  const memory = new ScrollMemory(window, document.createElement("main"), visit.signal, admitted);
  const grow = (value: number) => {
    height.value = value;
    for (const changed of [...observed]) changed();
  };
  return { memory, observed, grow };
}

test("it remembers each address and returns there once the content is long enough", () => {
  const { memory, observed, grow } = fixture();
  window.history.replaceState(null, "", "/library?view=all");
  window.scrollTo(0, 700);
  window.dispatchEvent(new Event("scroll"));
  window.history.replaceState(null, "", "/settings");
  expect(memory.at(location)).toBe(0);
  window.history.replaceState(null, "", "/library?view=all");
  expect(memory.at(location)).toBe(700);

  using scrolled = spyOn(window, "scrollTo");
  memory.restore(700);
  grow(window.innerHeight + 699);
  expect(scrolled.mock.calls).toEqual([[0, 0]]);
  grow(window.innerHeight + 700);
  expect(scrolled.mock.calls).toEqual([
    [0, 0],
    [0, 700],
  ]);
  expect(observed.size).toBe(0);
});

test("it gives way to the person's own scrolling, a later move and the end of the visit", () => {
  const { memory, observed } = fixture();
  memory.restore(700);
  expect(observed.size).toBe(1);
  window.dispatchEvent(new Event("wheel"));
  expect(observed.size).toBe(0);
  memory.restore(700);
  memory.restore(0);
  expect(observed.size).toBe(0);
  memory.restore(700);
  visit.abort();
  expect(observed.size).toBe(0);
});

test("revision anchors have independent scroll positions, which are cleared when admission ends", () => {
  let admitted = true;
  const { memory, observed } = fixture(() => admitted);
  const detail = "/workspace/library/projects/clip";
  window.history.replaceState(null, "", `${detail}#revision-first`);
  window.scrollTo(0, 120);
  memory.remember();
  window.history.replaceState(null, "", `${detail}#revision-second`);
  window.scrollTo(0, 200);
  memory.remember();
  const first = new URL(`${detail}#revision-first`, location.origin);
  expect(memory.at(first)).toBe(120);
  expect(memory.at(location)).toBe(200);

  memory.restore(120);
  expect(observed.size).toBe(1);
  admitted = false;
  memory.forget();
  expect(observed.size).toBe(0);
  window.scrollTo(0, 47);
  window.dispatchEvent(new Event("scroll"));
  expect(memory.at(first)).toBe(0);
  expect(memory.at(location)).toBe(0);
});
