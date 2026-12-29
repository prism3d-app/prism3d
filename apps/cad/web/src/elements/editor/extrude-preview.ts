import type { ViewBody } from "@prism3d/shared/viewport";
import { type Drawn, DrawStore } from "../../open/drawing";
import { type Depth, depthOf, inputOf } from "./extrude-draft";

type Candidate = { readonly bodies: readonly ViewBody[]; readonly issue?: string | undefined };
const unavailable: Candidate = { bodies: [], issue: "This profile and depth could not make a solid." };

function bodiesOf(packet: Drawn | undefined) {
  const drawing = new DrawStore();
  if (packet) drawing.receive(packet);
  return drawing.bodies;
}

function cutIssue(reason: "empty" | "split" | "no-material" | "unavailable", name: string) {
  const messages = {
    empty: `This would remove all of ${name}.`,
    split: `This would split ${name} apart.`,
    "no-material": `This would not remove anything. The cut misses ${name} or only touches it. Try another sketch, depth or body.`,
    unavailable: "This cut could not be previewed. Check the profile and depth.",
  };
  return messages[reason];
}

async function draw(draft: Depth): Promise<Candidate> {
  if (depthOf(draft) === undefined) return unavailable;
  const input = inputOf(draft);
  const { open, base, step, target } = draft;
  if (!("target" in input) || !target) {
    const bodies = bodiesOf(await open.previewExtrude(base.number, input));
    return bodies.length ? { bodies } : unavailable;
  }
  const packet = await open.previewCut(base.number, input, step?.id);
  if (packet?.status === "refused") return { bodies: [], issue: cutIssue(packet.reason, target.name) };
  const [original, ...removed] = bodiesOf(packet?.drawing);
  if (!original || !removed.length) return unavailable;
  return {
    bodies: [
      { ...original, translucent: true },
      ...removed.map((body): ViewBody => ({ ...body, color: [0.95, 0.24, 0.18] })),
    ],
  };
}

/** Runs at most one interactive request at a time, discarding late results. */
export class ExtrudePreview {
  #received: { readonly draft: Depth; readonly candidate: Candidate } | undefined;
  #pending: { readonly draft: Depth; readonly result: Promise<Candidate> } | undefined;
  #scene:
    | { readonly base: readonly ViewBody[]; readonly candidate: Candidate; readonly combined: readonly ViewBody[] }
    | undefined;

  constructor(
    private readonly draft: () => Depth | undefined,
    private readonly valid: (draft: Depth) => boolean,
    private readonly updated: () => void,
  ) {}

  clear() {
    this.#received = undefined;
    this.#scene = undefined;
  }

  #request(draft: Depth) {
    return this.valid(draft) ? draw(draft) : Promise.resolve(unavailable);
  }

  refresh() {
    const draft = this.draft();
    if (!draft || this.#pending || draft.committing) return;
    const result = this.#request(draft);
    this.#pending = { draft, result };
    void result.then((candidate) => {
      this.#pending = undefined;
      if (this.draft() === draft) {
        this.#received = { draft, candidate };
        this.updated();
      } else this.refresh();
    });
  }

  check(draft: Depth) {
    if (this.#received?.draft === draft) return this.#received.candidate;
    return this.#pending?.draft === draft ? this.#pending.result : this.#request(draft);
  }

  issue(draft: Depth) {
    return (
      draft.issue ?? (draft.target && this.#received?.draft === draft ? this.#received.candidate.issue : undefined)
    );
  }

  view(base: readonly ViewBody[]) {
    const draft = this.draft();
    const candidate = this.#received?.candidate;
    if (!draft || !candidate?.bodies.length || depthOf(draft) === undefined) return base;
    if (this.#scene?.base === base && this.#scene.candidate === candidate) return this.#scene.combined;
    const replaced = draft.target?.id ?? (draft.step && `${draft.step.id}/1`);
    const combined = [...base.filter(({ id }) => id !== replaced), ...candidate.bodies];
    this.#scene = { base, candidate, combined };
    return combined;
  }
}
