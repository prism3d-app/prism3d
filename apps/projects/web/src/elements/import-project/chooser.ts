import { html, nothing } from "lit";
import type { GroupedIntake } from "../../intake/grouped-intake";
import type { StartMode } from "../../intake/start-project";
import { alert, button, intakeClass } from "../../intake/ui";
import type { Library } from "../../screen/library";
import { DISCOVER, projectLink } from "../../screen/navigation";

type Options = {
  library: Library;
  grouped: GroupedIntake;
  project: string | undefined;
  savedRevisionId: string;
  startCopy(scope: string): void;
  start(mode: StartMode): void;
  cancel(): void;
};

export function chooser({ library, grouped, project, savedRevisionId, startCopy, start, cancel }: Options) {
  const { device, inbox } = grouped;
  const scope = library.importScope;
  if (scope) grouped.begin(scope);
  const canCopy =
    !project && scope && library.projects.some(({ can_move, file_count }) => can_move && file_count !== 0);
  return html`<div class=${intakeClass("grid")}>
    <section class=${`card ${intakeClass("panel")}`}>
      <p class=${intakeClass("label")}>From this device</p>
      <h3>${project ? `Add files to ${project}` : "Drop files to add them"}</h3>
      <p>Nothing is sent until you choose Save to Library on the next screen.</p>
      ${scope ? device.render() : alert("no_scope", "Reload Library to check your profile before choosing files.")}
      <p>Native CAD, STEP, IGES, STL, OBJ, PLY and 3MF</p>
      ${
        canCopy
          ? html`<div>
        <button id=${savedRevisionId} type="button" data-action="text" aria-describedby=${`${savedRevisionId}-hint`}
          ?disabled=${device.reading} @click=${() => startCopy(scope)}>From a saved revision</button>
        <p id=${`${savedRevisionId}-hint`} class=${intakeClass("hint")}>Start a project or a new model from a file already in Library.</p>
      </div>`
          : nothing
      }
      ${
        project
          ? nothing
          : html`<div class=${intakeClass("actions")}>
            ${button("Write an idea", () => start("idea"), { secondary: true, disabled: device.reading })}
            ${button("Save a link only", () => start("reference"), { secondary: true, disabled: device.reading })}
          </div>`
      }
      <div>${button(project ? "Back to project" : "Back to Library", cancel)}</div>
    </section>
    <aside class=${`card ${intakeClass("panel")}`}>
      <p class=${intakeClass("label")}>Details</p><h3>Other places to get files</h3>
      <p>Already downloaded a design? Drop it here and add the original listing and credit during review.</p>
      ${projectLink(
        DISCOVER,
        html`Community downloads <small>Find a design and download it on the original site.</small>`,
        { className: intakeClass("link") },
      )}
      ${scope ? inbox.render(library.inboxes ?? [], (source) => device.inbox(source), device.reading) : nothing}
    </aside>
  </div>`;
}
