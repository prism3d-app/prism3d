import { expect, type Page } from "@playwright/test";
import type { Design } from "../../../apps/cad/web/src/design/design";
import type * as Open from "../../../apps/cad/web/src/open/open-design";
import { files, signIn } from "./unsaved";

export interface Block {
  /** `s_0001` for the first when it is left out. */
  readonly id?: string;
  readonly name: string;
  readonly type: "block" | "slow" | "plate" | "hole" | "rounding";
  readonly size?: string;
  /** In place of `size`. */
  readonly input?: Readonly<Record<string, unknown>>;
}

/**
 * No tool can make or change a design yet, so this puts one with these blocks in the editor and, once it is built or at
 * once, changes the parameter `size` from 20 mm.
 */
export async function changeInEditor(page: Page, blocks: readonly Block[], size: string, waits: boolean) {
  await signIn(page, "maker");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.evaluate(
    async ({ handle, worker, blocks, size, waits }) => {
      const { OpenDesign }: typeof Open = await import(handle);
      const steps = blocks.map(({ id, name, type, size = "", input = { size } }, at) => ({
        id: id ?? `s_${(at + 1).toString(36).padStart(4, "0")}`,
        type,
        version: 1,
        name,
        enabled: true,
        madeBy: "person" as const,
        input,
      }));
      const parameters = [{ id: "p_size", name: "size", kind: "length" as const, value: "20 mm", note: "" }];
      const design = new OpenDesign(
        "Sensor case",
        { units: "mm", parameters, steps: steps as Design["steps"], bodies: [] },
        {},
        () => new Worker(worker, { type: "module" }),
      );
      const editor = document.querySelector("cad-editor");
      if (!editor) throw new Error("The editor is not open");
      Object.assign(editor, { design });
      await design.opened;
      while (waits && design.shown.isBuilding) await new Promise((done) => setTimeout(done, 20));
      await design.run({ type: "parameter.change", parameter: "p_size", value: size });
    },
    { ...files, blocks, size, waits },
  );
}
