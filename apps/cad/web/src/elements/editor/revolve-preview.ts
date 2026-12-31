import { fitsScene, type ViewBody } from "@prism3d/shared/viewport";
import { DrawStore } from "../../open/drawing";
import { type AngleDraft, angleOf, revolveInput } from "./revolve-draft";

type Preview = { readonly draft: AngleDraft; readonly bodies: readonly ViewBody[] };

async function candidate(draft: AngleDraft) {
  if (angleOf(draft) === undefined) return [];
  const packet = await draft.open.previewRevolve(draft.base.number, revolveInput(draft), draft.step?.id);
  const view = new DrawStore();
  if (packet) view.receive(packet);
  return view.bodies;
}

/** At most one preview is in flight. Never publish one for another text, axis, or revision. */
export class RevolvePreview {
  #pending: { readonly draft: AngleDraft; readonly result: Promise<readonly ViewBody[]> } | undefined;
  #ready: Preview | undefined;
  #scene:
    | { readonly base: readonly ViewBody[]; readonly preview: Preview; readonly result: readonly ViewBody[] }
    | undefined;

  constructor(
    private readonly current: () => AngleDraft | undefined,
    private readonly changed: () => void,
  ) {}

  reset() {
    this.#ready = undefined;
    this.#scene = undefined;
  }

  refresh() {
    const draft = this.current();
    if (!draft || this.#pending || this.#ready?.draft === draft) return;
    const result = candidate(draft).catch(() => []);
    this.#pending = { draft, result };
    void result.then((bodies) => {
      this.#pending = undefined;
      if (this.current() !== draft) return this.refresh();
      this.#ready = { draft, bodies };
      this.changed();
    });
  }

  async check(draft: AngleDraft) {
    while (this.current() === draft) {
      if (this.#ready?.draft === draft) return this.#ready.bodies.length > 0;
      this.refresh();
      await this.#pending?.result;
    }
    return false;
  }

  issue(draft: AngleDraft) {
    if (this.#ready?.draft !== draft || this.#ready.bodies.length || angleOf(draft) === undefined) return undefined;
    return "axis" as const;
  }

  view(base: readonly ViewBody[]) {
    const preview = this.#ready;
    const draft = this.current();
    if (!preview?.bodies.length || !draft || preview.draft !== draft) return base;
    if (this.#scene?.base === base && this.#scene.preview === preview) return this.#scene.result;
    const replaced = draft.step && `${draft.step.id}/1`;
    const result = [
      ...base.filter(({ id }) => id !== replaced),
      ...preview.bodies.map((body): ViewBody => ({ ...body, translucent: true, color: [0.48, 0.87, 0.99] })),
    ];
    this.#scene = { base, preview, result: fitsScene(result) ? result : base };
    return this.#scene.result;
  }
}
