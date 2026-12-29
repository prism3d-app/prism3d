import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { Editing } from "../../open/editing";
import { OpenDesign } from "../../open/open-design";
import type { StepRefused } from "../../open/worker-messages";
import type { StepInspection } from "../../step/inspection";

export type StepImportState = { readonly name: string } & (
  | { readonly phase: "reading" }
  | { readonly phase: "inspected"; readonly inspection: StepInspection }
  | { readonly phase: "refused"; readonly reason: StepRefused }
);

interface Pending {
  readonly runtime: BrowserRuntime;
  readonly access: AbortSignal;
  readonly design: OpenDesign;
  readonly name: string;
  readonly show: (state: StepImportState | undefined) => void;
}

/** Holds the candidate only during this visit and verified session. Open work starts on acceptance. */
export class StepImport {
  #pending: Pending | undefined;

  get active() {
    return this.#pending !== undefined;
  }

  async read(runtime: BrowserRuntime, file: File, show: Pending["show"]) {
    this.cancel();
    const access = runtime.sessionSignal;
    const profile = runtime.session?.access.profile;
    if (!access || !profile) return;
    const { name } = file;
    const title = name.replace(/(?<=.)\.st(?:e)?p$/i, "");
    const design = new OpenDesign(
      title,
      { stepFile: file, sourceName: name },
      { profile, editing: new Editing(runtime) },
    );
    const pending = { runtime, access, name, show, design };
    this.#pending = pending;
    access.addEventListener("abort", this.cancel, { once: true });
    show({ phase: "reading", name });
    const result = await design.inspected;
    if (this.#pending !== pending || result === undefined) return;
    if (typeof result === "string") return this.#refuse(pending, result);
    show({ phase: "inspected", name, inspection: result });
  }

  accept = () => {
    const pending = this.#pending;
    if (!pending) return;
    const { design, runtime, access } = pending;
    if (access.aborted || runtime.openWork.find((one) => one instanceof OpenDesign)) return this.cancel();
    if (!design.acceptStep()) return this.#refuse(pending, "failed");
    this.#release(pending);
    runtime.openWork.hold(design);
  };

  cancel = () => {
    const pending = this.#pending;
    if (!pending) return;
    this.#release(pending);
    pending.design.close();
  };

  #refuse({ name, design, show }: Pending, reason: StepRefused) {
    design.close();
    show({ phase: "refused", name, reason });
  }

  #release({ access, show }: Pending) {
    this.#pending = undefined;
    access.removeEventListener("abort", this.cancel);
    show(undefined);
  }
}
