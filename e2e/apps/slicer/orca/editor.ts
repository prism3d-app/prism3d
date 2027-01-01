import ModelWorker from "../../../../apps/slicer/web/src/open/model.worker?worker&inline";
import { OpenModel } from "../../../../apps/slicer/web/src/open/open-model";
import { plateLines } from "../../../../apps/slicer/web/src/placement/plate-grid";
import { ViewportView } from "../../../../shared/web/src/viewport/surface";

// Measurement build only. Retain the actual model session and plate draw
// buffers while the existing proof checks, slices and previews one snapshot.
const source = document.createElement("input");
source.type = "file";
source.id = "source";
const plate = new ViewportView();
plate.label = "Editor plate";
// ViewportView normally fills an absolutely positioned workspace. Keep
// it in flow here so its canvas cannot cover the real Slice/Cancel buttons.
plate.style.position = "relative";
plate.style.height = "320px";
document.querySelector("slicer-page")?.before(source, plate);
let model: OpenModel | undefined;
window.addEventListener("pagehide", () => model?.close());

async function select(number: number) {
  const file = source.files?.[0];
  const picker = document.querySelector<HTMLInputElement>('input[aria-label="Local model"]');
  if (!file || !picker) throw new Error("Missing local file");
  const start = performance.now();
  if (model?.deviceFile !== file) {
    model?.close();
    model = new OpenModel(file.name, file, () => new ModelWorker());
  }
  const opened = await model.opened;
  if (opened?.status !== "ready") throw new Error(`Cannot open model: ${opened?.status}`);
  const id = model.plates.find(({ sourceNumber }) => sourceNumber === number)?.id;
  if (!id) throw new Error(`Cannot find authored plate ${number}`);
  const preview = (await model.preview(id))?.result;
  if (preview?.status !== "ready") throw new Error("Cannot draw plate");
  plate.bodies = [...preview.bodies, ...plateLines(preview.bed, preview.area)];
  plate.fitBounds = preview.area;
  await plate.updateComplete;
  plate.fit();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const drawn = performance.now();
  const snapshot = await model.preparePlate(id);
  if (snapshot?.status !== "ready") throw new Error("Cannot prepare plate");
  const transfer = new DataTransfer();
  transfer.items.add(new File([snapshot.file], snapshot.encoding === "stl" ? "plate.stl" : "plate.3mf"));
  picker.files = transfer.files;
  picker.dispatchEvent(new Event("change"));
  return {
    plates: opened.plates.length,
    editorMs: drawn - start,
    prepareMs: performance.now() - drawn,
    editorNotice: plate.querySelector(".viewport-view-notice")?.textContent ?? null,
    drawBytes: plate.bodies.reduce(
      (sum, { geometry }) => sum + geometry.points.byteLength + (geometry.triangles?.byteLength ?? 0),
      0,
    ),
    snapshotBytes: snapshot.file.size,
  };
}

declare global {
  interface Window {
    selectPlate: typeof select;
  }
}
window.selectPlate = select;
