import { html, nothing } from "lit";
import { type Draft, listDrafts, watchDrafts } from "../../drafts/drafts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0);

/** When it was last edited, as a person says it. */
export function ago(then: number, now = Date.now()) {
  const past = now - then;
  if (past < MINUTE) return "just now";
  const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (past < HOUR) return relative.format(-Math.floor(past / MINUTE), "minute");
  // The clocks can change in between, so a day is not always 24 hours.
  const days = Math.round((midnight(now) - midnight(then)) / DAY);
  if (days === 0) return relative.format(-Math.floor(past / HOUR), "hour");
  if (days < 30) return relative.format(-days, "day");
  return `on ${new Date(then).toLocaleDateString("en", { day: "numeric", month: "long", year: "numeric" })}`;
}

/** Follows the profile's unsaved designs, and gives none when the browser cannot keep any. */
export function followDrafts(profile: string, tell: (drafts: readonly Draft[]) => void) {
  let isOver = false;
  const read = async () => {
    try {
      const drafts = await listDrafts(profile);
      if (!isOver) tell(drafts);
    } catch (error) {
      console.error(error);
    }
  };
  const stop = watchDrafts(() => void read());
  void read();
  return () => {
    isOver = true;
    stop();
  };
}

export function unsavedList(drafts: readonly Draft[]) {
  if (!drafts.length) return nothing;
  const ask = (name: "cad-draft" | "cad-discard", detail: Draft) => (event: Event) =>
    event.target?.dispatchEvent(new CustomEvent(name, { bubbles: true, detail }));
  return html`
    <div class="cad-start-unsaved">
      <h3 class="cad-start-unsaved-title" id="cad-start-unsaved" tabindex="-1">Not saved yet</h3>
      <p class="cad-start-unsaved-note">
        Until you save, only you can open these designs, and only in this browser. They don’t expire. Clearing browser
        data deletes them.
      </p>
      <ul class="cad-start-drafts" aria-labelledby="cad-start-unsaved">
        ${drafts.map(
          (draft) => html`
            <li class="cad-start-draft">
              <div class="cad-start-draft-about">
                <p class="cad-start-draft-name">${draft.name}</p>
                <p class="cad-start-draft-time">Edited ${ago(draft.editedAt)}</p>
              </div>
              <button type="button" data-action="secondary" aria-label="Open ${draft.name}" @click=${ask("cad-draft", draft)}>Open</button>
              <button type="button" data-action="text" aria-label="Discard ${draft.name}" @click=${ask("cad-discard", draft)}>Discard</button>
            </li>`,
        )}
      </ul>
    </div>`;
}
