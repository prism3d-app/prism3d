import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import type { CopySession, CopySource } from "../../../open/model-copy";
import type { PlacementScene } from "../../../open/model-placement";
import { PartCopyControls } from "../part-copy-controls";
import { PartDialog } from "../part-dialog-host";

const bounds = [
  [0, 0, 0],
  [4, 4, 1],
] as const;
const scene: PlacementScene = {
  status: "ready",
  area: bounds,
  bed: [
    [0, 0],
    [4, 0],
    [0, 4],
  ],
  bodies: [],
  occurrences: [],
};
const source: CopySource = {
  part: { source: 0, plate: 1, index: 0, copy: 1 },
  bounds,
  start: 0,
  end: 1,
  name: "Bracket",
  transform: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [0, 0, 0],
  ],
};

function fixture() {
  let available = true;
  const commits: number[] = [];
  const host = document.createElement("section");
  document.body.append(host);
  const controls = new PartCopyControls(() => {});
  const close = () => {
    controls.clear();
    dialog.close();
  };
  const dialog = new PartDialog(host, close);
  const session: CopySession = {
    selected: [source, source, source],
    max: 4,
    current: () => available,
    preview: (count) =>
      available && count >= 1 && count <= 2 && Number.isInteger(count)
        ? {
            scene,
            bounds,
            bodies: [],
            possibleOverlap: count === 2,
            apply: () => available && !!commits.push(count),
          }
        : undefined,
  };
  const open = () => controls.open(session, 5, dialog, close);
  const field = () => within(dialog.element).getByRole<HTMLInputElement>("spinbutton", { name: "Copies of each" });
  function set(value: string) {
    fireEvent.input(field(), { target: { value } });
  }
  const submit = () => {
    const form = dialog.element.querySelector("form");
    if (!form) throw new Error("No copy form");
    fireEvent.submit(form);
  };
  return {
    open,
    field,
    set,
    submit,
    controls,
    element: dialog.element,
    commits,
    invalidate: () => {
      available = false;
    },
    cleanup: () => {
      close();
      host.remove();
    },
  };
}

test("copy shows quantity, previews the actual choice, and makes no edits until submit", () => {
  const f = fixture();
  try {
    f.open();
    const { getByText } = within(f.element);
    expect(f.field().value).toBe("1");
    expect(getByText(/Bracket \(copy 1\), Bracket \(copy 1\), …/)).toBeTruthy();
    expect(getByText("3 new parts. 8 parts after copying.").isConnected).toBe(true);
    f.set("3");
    expect(f.controls.draft).toBeUndefined();
    expect(getByText("These copies exceed the preview limit.").isConnected).toBe(true);
    f.submit();
    f.set("0");
    expect(getByText("Enter a whole number from 1 to 4.").isConnected).toBe(true);
    f.set("2");
    expect(f.controls.draft?.possibleOverlap).toBe(true);
    expect(getByText(/may overlap/)).toBeTruthy();
    expect(f.commits).toEqual([]);
    f.submit();
    expect(f.commits).toEqual([2]);
    expect(f.element.open).toBe(false);
    expect(f.controls.draft).toBeUndefined();
  } finally {
    f.cleanup();
  }
});

test("Cancel clears the projection and a stale selection cannot commit or reopen the draft", () => {
  const f = fixture();
  try {
    f.open();
    fireEvent.click(within(f.element).getByRole("button", { name: "Cancel" }));
    expect(f.controls.draft).toBeUndefined();
    f.open();
    f.invalidate();
    expect(f.controls.draft).toBeUndefined();
    f.submit();
    expect(
      within(f.element).getByText("The selected parts are no longer available at these positions.").isConnected,
    ).toBe(true);
    f.open();
    expect(f.element.getAttribute("aria-label")).toBe("Parts not copied");
    expect(f.commits).toEqual([]);
  } finally {
    f.cleanup();
  }
});
