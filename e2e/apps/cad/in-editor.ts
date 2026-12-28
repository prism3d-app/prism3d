import { expect, type Page } from "@playwright/test";
import type { Step, Units } from "../../../apps/cad/web/src/design/design";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type * as Open from "../../../apps/cad/web/src/open/open-design";
import { files, signIn } from "./unsaved";

type ReferenceInput = Readonly<Record<string, string | readonly string[]>>;

export interface Block {
  /** `s_0001` for the first when it is left out. */
  readonly id?: string;
  readonly name: string;
  readonly type: "block" | "slow" | "plate" | "hole" | "rounding" | "face-probe";
  readonly size?: string;
  /** In place of `size`. */
  readonly input?: Readonly<Record<string, string | boolean | ReferenceInput | readonly ReferenceInput[]>>;
}

export const editorIn = (page: Page) => page.locator("cad-editor");

/** Put a design with real modeled geometry in the editor without needing authoring tools. */
export async function openInEditor(page: Page, blocks: readonly Block[], units: Units = "mm") {
  await signIn(page, "maker");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.evaluate(
    async ({ handle, worker, blocks, units }) => {
      const { OpenDesign }: typeof Open = await import(handle);
      const steps = blocks.map<Step>(({ id, name, type, size = "", input = { size } }, at) => ({
        id: id ?? `s_${(at + 1).toString(36).padStart(4, "0")}`,
        type,
        version: 1,
        name,
        enabled: true,
        madeBy: "person",
        input,
      }));
      const parameters = [{ id: "p_size", name: "size", kind: "length" as const, value: "20 mm", note: "" }];
      const design = new OpenDesign(
        "Sensor case",
        { units, parameters, steps, bodies: [] },
        {},
        () => new Worker(worker, { type: "module" }),
      );
      const editor = document.querySelector<CadEditor>("cad-editor");
      if (!editor) throw new Error("The editor is not open");
      editor.design = design;
      const refused = await design.opened;
      if (refused) throw new Error(`Could not open the test design: ${refused}`);
    },
    { ...files, blocks, units },
  );
}

/** Change `size` from 20 mm, either during the first build or after it finishes. */
export async function changeInEditor(page: Page, blocks: readonly Block[], size: string, waits: boolean) {
  await openInEditor(page, blocks);
  const editor = editorIn(page);
  if (waits) await expect.poll(() => editor.evaluate(({ design }: CadEditor) => design?.shown.isBuilding)).toBe(false);
  await editor.evaluate(
    ({ design }: CadEditor, value) => design?.run({ type: "parameter.change", parameter: "p_size", value }),
    size,
  );
}
