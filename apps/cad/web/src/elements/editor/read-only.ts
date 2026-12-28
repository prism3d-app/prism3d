import { html, nothing } from "lit";
import type { ReadOnly } from "../../open/editing";
import type { OpenDesign } from "../../open/open-design";

type Viewed = Pick<OpenDesign, "name" | "isSaved">;

interface Message {
  readonly title: string;
  readonly detail: string;
}

/** The first of someone's names. */
const short = (name: string | undefined) => name?.split(" ")[0] ?? "they";

function editing({ name, isSaved }: Viewed, { holder }: ReadOnly): Message {
  const who = holder.isSelf ? "You’re" : `${holder.name ?? "Someone else"} is`;
  const where = holder.isSelf ? " in another tab or on another device" : "";
  const title = `Read only · ${who} editing ${name}${where}.`;
  if (!isSaved) {
    const until = holder.isSelf
      ? "you’ve finished there"
      : `${short(holder.name)} ${holder.name ? "has" : "have"} finished`;
    return { title, detail: `Your changes are kept in this browser. You can save them when ${until}.` };
  }
  const theirs = holder.isSelf
    ? "your unsaved changes there"
    : `${holder.name ? `${short(holder.name)}’s` : "their"} unsaved changes`;
  return { title, detail: `You’re viewing the last saved revision, not ${theirs}.` };
}

function finished({ holder, finished }: ReadOnly): Message {
  const who = holder.isSelf ? "You’ve" : `${holder.name ?? "The other person"} has`;
  const newer = finished?.newer;
  return {
    title: `${who} finished editing${holder.isSelf ? " elsewhere" : ""}.`,
    detail: newer ? `Revision ${newer.revision} is the newest.` : "Nothing newer was saved.",
  };
}

/** Says who has the design, and offers it once they have finished. */
export function readOnlyCard(design: Viewed, readOnly: ReadOnly | undefined, edit: () => void) {
  if (!readOnly) return nothing;
  const { title, detail } = readOnly.finished ? finished(readOnly) : editing(design, readOnly);
  return html`
    <div class="cad-editor-message" role="status" aria-label="Editing">
      <h2 class="cad-editor-section-title">${title}</h2>
      <p class="cad-editor-reason">${detail}</p>
      ${
        readOnly.finished
          ? html`<button type="button" class="cad-editor-edit" data-action="primary" @click=${edit}>Start editing</button>`
          : nothing
      }
    </div>`;
}
