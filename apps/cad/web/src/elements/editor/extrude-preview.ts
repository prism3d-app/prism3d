import type { ViewBody } from "@prism3d/shared/viewport";
import { type Drawn, DrawStore } from "../../open/drawing";
import { type Depth, hasExtent, inputOf } from "./extrude-draft";

type Candidate = { readonly bodies: readonly ViewBody[]; readonly issue?: string | undefined };
const unavailable: Candidate = { bodies: [], issue: "This profile and depth could not make a solid." };

function bodiesOf(packet: Drawn | undefined) {
  const drawing = new DrawStore();
  if (packet) drawing.receive(packet);
  return drawing.bodies;
}

function cutIssue(reason: "empty" | "split" | "no-material" | "unavailable", name: string, through: boolean) {
  const tryDepth = through ? " Try Depth or another sketch." : "";
  const messages = {
    empty: `This would remove all of ${name}.${tryDepth}`,
    split: `This would split ${name} apart.${tryDepth}`,
    "no-material": `This would not remove anything. The cut misses ${name} or only touches it. ${
      through ? "Try another sketch or body." : "Try another sketch, depth or body."
    }`,
    unavailable: through
      ? "This cut could not be previewed. Check the sketch and target."
      : "This cut could not be previewed. Check the profile and depth.",
  };
  return messages[reason];
}

async function draw(draft: Depth): Promise<Candidate> {
  if (!hasExtent(draft)) return unavailable;
  const input = inputOf(draft);
  const { open, base, step } = draft;
  if (!("target" in input)) {
    const bodies = bodiesOf(await open.previewExtrude(base.number, input));
    return bodies.length ? { bodies } : unavailable;
  }
  const packet = await open.previewCut(base.number, input, step?.id);
  if (packet?.status === "refused")
    return {
      bodies: [],
      issue: cutIssue(packet.reason, draft.target?.name ?? "the chosen body", draft.end === "through"),
    };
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

  ready(draft: Depth) {
    return this.#received?.draft === draft && this.#received.candidate.bodies.length > 0;
  }

  forCommit() {
    const draft = this.draft();
    return draft && !draft.committing && (!draft.end || this.ready(draft)) ? draft : undefined;
  }

  view(base: readonly ViewBody[]) {
    const draft = this.draft();
    const candidate = this.#received?.candidate;
    if (!draft || !candidate?.bodies.length || !hasExtent(draft)) return base;
    if (this.#scene?.base === base && this.#scene.candidate === candidate) return this.#scene.combined;
    const replaced = draft.target?.id ?? (draft.step && `${draft.step.id}/1`);
    const combined = [...base.filter(({ id }) => id !== replaced), ...candidate.bodies];
    this.#scene = { base, candidate, combined };
    return combined;
  }
}
