import { afterEach } from "bun:test";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { bodyId } from "@prism3d/shared/viewport";
import { fireEvent, screen, within } from "@testing-library/dom";
import { html, nothing, render } from "lit";
import type { ArrangeProposal, FillProposal } from "../../../open/arrange-projection";
import type { EditorPlateId } from "../../../open/editor-document";
import type { PlacementScene } from "../../../open/model-placement";
import { OpenModel } from "../../../open/open-model";
import type { PartRef } from "../../../open/part-membership";
import type { LoadParts } from "../../../open/staged-parts";
import type { OrientProposal, TurnProposal } from "../../../open/turn-projection";
import type { FromWorker, Item, LoadedParts, Ready, ToWorker } from "../../../open/worker-side";
import { plateKeys } from "../panels";
import { PartControls } from "../part-controls";
import { PartCopyControls } from "../part-copy-controls";
import { partLockBadge, partRow, partRows, plateDropHandlers, plateStatus } from "../part-row";
import { PlacementControls } from "../placement-controls";

export const original: PartRef = { source: 0, plate: 7, index: 5 };
const rows: readonly Item[] = [
  { index: 0, name: null, printable: true, ref: original },
  { index: 1, name: "Spacer", printable: true, ref: { source: 0, plate: 7, index: 6 } },
  { index: 2, name: "Read-only reference", printable: false },
];

const ready: Ready = {
  status: "ready",
  format: "3mf",
  plates: [
    { number: 7, name: "Body", items: 3, outside: 0 },
    { number: 12, name: "Spare", items: 0, outside: 0 },
    { number: 20, name: null, items: 0, outside: 0 },
    { number: 23, name: "Unverified", items: 0, outside: 0, acceptsParts: false },
  ],
  warnings: 0,
  notes: 0,
};

// Hold the worker reply at the actual port: the runtime, staging, reference admission and document are real.
class PartWorker extends EventTarget {
  readonly intake = Promise.withResolvers<LoadParts>();
  readonly discarded = Promise.withResolvers<number>();
  readonly turning = Promise.withResolvers<Extract<ToWorker, { type: "turn" }>>();
  readonly orienting = Promise.withResolvers<Extract<ToWorker, { type: "orient" }>>();
  readonly arranging = Promise.withResolvers<Extract<ToWorker, { type: "arrange" }>>();
  readonly filling = Promise.withResolvers<Extract<ToWorker, { type: "fill" }>>();
  answerArrange?: (message: Extract<ToWorker, { type: "arrange" }>) => ArrangeProposal | undefined;

  postMessage(message: ToWorker) {
    switch (message.type) {
      case "open":
        this.#send({ type: "opened", result: ready });
        return;
      case "items":
        this.#send({ type: "items", id: message.id, rows });
        return;
      case "load-parts":
        this.intake.resolve(message);
        return;
      case "turn":
        this.turning.resolve(message);
        return;
      case "orient":
        this.orienting.resolve(message);
        return;
      case "arrange":
        this.arranging.resolve(message);
        if (this.answerArrange) this.finishArrange(message.id, this.answerArrange(message));
        return;
      case "fill":
        this.filling.resolve(message);
        return;
      case "discard-parts":
        this.discarded.resolve(message.source);
        this.#send({ type: "discard-parts", id: message.id });
        return;
      default:
        throw new Error(`Unexpected part-control worker message: ${message.type}`);
    }
  }

  finish({ id }: LoadParts, result: LoadedParts) {
    this.#send({ type: "load-parts", id, result });
  }

  finishTurn(id: number, result: TurnProposal | undefined) {
    this.#send({ type: "turn", id, result });
  }

  finishOrient(id: number, result: OrientProposal | undefined) {
    this.#send({ type: "orient", id, result });
  }

  finishArrange(id: number, result: ArrangeProposal | undefined) {
    this.#send({ type: "arrange", id, result });
  }

  finishFill(id: number, result: FillProposal | undefined) {
    this.#send({ type: "fill", id, result });
  }

  terminate() {}

  #send(data: FromWorker) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
});

interface FixtureOptions {
  readonly selected?: EditorPlateId;
  readonly fetch?: FetchApi;
  readonly copying?: boolean;
}

export async function mountPartControls({ selected = "plate1", fetch, copying }: FixtureOptions = {}) {
  const chooser = document.createElement("section");
  chooser.setAttribute("aria-label", "Projects revision chooser");
  const runtime = new BrowserRuntime({
    installed: fetch ? [{ id: "projects", apiBase: "/api/projects/" }] : [],
    ...(fetch && { fetch }),
    placeElement: async (owner, tag) => {
      if (owner !== "projects" || tag !== "projects-choose-file") throw new Error("Unexpected Library publication");
      return chooser;
    },
  });
  runtime.setSession({ epoch: 1, access: { profile: "fixture", role: "admin", version: 1 } });
  const worker = new PartWorker();
  const model = new OpenModel("Body.3mf", new File(["primary fixture"], "Body.3mf"), () => worker);
  const host = document.createElement("div");
  const placement = copying ? new PlacementControls(model.parts.placement, () => {}) : undefined;
  let draw = () => {};
  const controls = new PartControls(
    host,
    runtime,
    model,
    undefined,
    placement,
    copying ? new PartCopyControls(() => {}) : undefined,
    undefined,
    () => draw(),
  );
  document.body.append(host);
  cleanups.push(() => {
    controls.close();
    model.close();
    runtime.openWork.end();
    runtime.setSession(null);
    host.remove();
  });
  await model.opened;
  const source = model.plates[0];
  if (!source) throw new Error("Missing source plate");
  const items = await model.items(source.id, 0);
  host.addEventListener("keydown", (event) => plateKeys(host, undefined, event, placement));
  const membership = model.parts.membership(source.id);
  if (placement && membership) {
    const scene: PlacementScene = {
      status: "ready",
      area: [
        [0, 0, 0],
        [12, 12, 1],
      ],
      bed: [
        [0, 0],
        [12, 0],
        [0, 12],
      ],
      bodies: [{ id: bodyId("primary"), geometry: { points: new Float32Array([0, 0, 0, 4, 0, 0, 0, 4, 1]) } }],
      occurrences: [
        {
          part: original,
          name: null,
          bounds: [
            [0, 0, 0],
            [4, 4, 1],
          ],
          start: 0,
          end: 1,
        },
      ],
    };
    model.parts.placement.observe(scene, source.id, membership);
    placement.sync(source.id, scene);
  }
  draw = () =>
    render(
      html`
      ${controls.add(model.plates.find(({ id }) => id === selected))}
      ${controls.tools(source)}
      ${controls.arrange.notice(source)}
      ${controls.fill.notice(source)}
      ${model.plates.map((plate) => {
        const { over, drop } = plateDropHandlers(controls, plate.id);
        return html`<button data-plate-actions=${plate.id} @dragover=${over} @drop=${drop}>
          Plate ${plate.number} actions
        </button>`;
      })}
      <ul aria-label="Parts on source plate">
        ${partRows(items ?? [], source, controls, model.parts.lockedParts(source.id))}
      </ul>
      ${partLockBadge(model.parts.lockedParts(source.id).length)}
      ${plateStatus(source, ready.format, placement?.lay.status, controls.orient.status, nothing)}`,
      host,
    );
  draw();
  return {
    model,
    worker,
    controls,
    draw,
    showAddedWarning: (item: Item) => render(html`<ul>${partRow(item, source, controls)}</ul>`, host),
  };
}

export function dialog(name: string) {
  return screen.getByRole("dialog", { name });
}

export function dialogButton(label: string, name: string) {
  return within(dialog(label)).getByRole("button", { name });
}

export function chooseDevice(file?: File) {
  fireEvent.click(screen.getByRole("button", { name: "Add part" }));
  const picker = within(dialog("Add part")).getByLabelText("Part file");
  if (!(picker instanceof HTMLInputElement)) throw new Error("Missing part file input");
  // Supply the file picker's answer only if the actual device action opens it.
  picker.addEventListener(
    "click",
    () => {
      const transfer = new DataTransfer();
      if (file) transfer.items.add(file);
      picker.files = transfer.files;
      fireEvent.change(picker);
    },
    { once: true },
  );
  fireEvent.click(dialogButton("Add part", "From this device"));
  return picker;
}

export function drag(target: HTMLElement, type: string, dataTransfer?: DataTransfer) {
  const event = new DragEvent(type, { bubbles: true, cancelable: true, ...(dataTransfer && { dataTransfer }) });
  // Happy DOM aliases DragEvent to Event; supply only the init field it drops.
  if (dataTransfer && event.dataTransfer !== dataTransfer)
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  fireEvent(target, event);
  return event;
}
