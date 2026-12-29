import type { Draft } from "../../drafts/drafts";
import type { SavedDesign } from "../../open/saved-design";

declare global {
  interface HTMLElementEventMap {
    "cad-file": CustomEvent<File>;
    "cad-saved": CustomEvent<SavedDesign>;
    "cad-edit": CustomEvent<SavedDesign | undefined>;
    "cad-draft": CustomEvent<Draft>;
    "cad-discard": CustomEvent<Draft>;
    "projects-file-chosen": CustomEvent<SavedDesign>;
  }
}
