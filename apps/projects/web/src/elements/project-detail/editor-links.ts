import {
  type LibraryEditor,
  type RevisionSelection,
  revisionEditorPath,
  supportsRevision,
} from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import { followedLink } from "../../../../../../shared/web/src/links";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { projectsHref } from "../../screen/owner";
import { fragmentHref } from "./fragments";

const editors = ["cad", "slicer"] as const;
const names = { cad: "CAD", slicer: "Slicer" };

export const editorLinkId = (editor: LibraryEditor, anchor: string) => `${editor}-${anchor}`;

export function returnEditor(page: Document): LibraryEditor | undefined {
  const editor: unknown = page.defaultView?.history.state?.libraryEditor;
  return editors.find((item) => item === editor);
}

/** The shell follows the link. Before it leaves, give Back and the Library sidebar the selected revision. */
function remember(event: MouseEvent, editor: LibraryEditor, revisionId: string) {
  const anchor = followedLink(event);
  const view = anchor?.ownerDocument.defaultView;
  if (!view) return;
  const { pathname, search } = view.location;
  const href = pathname + search + fragmentHref("revision", revisionId);
  view.history.replaceState({ ...view.history.state, libraryEditor: editor }, "", href);
}

export class EditorLinks {
  private readonly size: ScreenSize;

  constructor(private readonly host: LitElement) {
    this.size = new ScreenSize(host, () => {});
  }

  render(runtime: BrowserRuntime, selection: RevisionSelection, fileName: string, label: string) {
    if (this.size.isPhone) return nothing;
    return editors.map((editor) => {
      if (!runtime.apiBase(editor) || !supportsRevision(editor, fileName)) return nothing;
      const name = `Open in ${names[editor]}`;
      return html`<a class="link-chip" id=${editorLinkId(editor, `revision-${selection.revisionId}`)}
        href=${projectsHref(this.host.ownerDocument, revisionEditorPath(editor, selection))}
        aria-label=${`${name}: ${label}`} @click=${(event: MouseEvent) => remember(event, editor, selection.revisionId)}
        >${name}</a>`;
    });
  }
}
