import { svg } from "lit";
import type { Corner } from "./sketch-input";

/** Every place an end can stop. The chosen one is larger. */
export function stopMarks(
  marks: readonly { readonly point: Corner; readonly chosen: boolean }[] | undefined,
  radius: number,
) {
  return marks?.map(
    ({ point: [x, y], chosen }, at) =>
      svg`<circle class="cad-editor-sketch-corner" data-stop=${at} ?data-chosen=${chosen} cx=${x} cy=${-y}
        r=${chosen ? 1.6 * radius : radius} />`,
  );
}
