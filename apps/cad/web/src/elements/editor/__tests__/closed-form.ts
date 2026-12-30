import { expect } from "bun:test";
import { waitFor } from "@testing-library/dom";

/** Compare presence, not the node. Formatting a still-open editor's entire DOM on each retry can exhaust Bun's heap. */
export const closedForm = (find: (name: string) => HTMLElement | null, name: string) =>
  waitFor(() => expect(find(name) === null).toBe(true));
