import { html, nothing } from "lit";
import { PRINT_UPLOADS, printUploadAddress } from "../../../../../../shared/web/src/print-uploads";
import { type Attempt, type PrintUpload, UploadRefused } from "./api";
import { status } from "./status";
import { action, aside, detailTitle, frame, listTitle, uploadBanner, uploadLink } from "./views";

export type Send = { attempt: Attempt; pending: boolean; error?: Error };
type Picker = { select: (event: Event) => void; choose: () => void; retry: () => void };

export function uploadRows(
  uploads: PrintUpload[],
  send: Send | undefined,
  { select, choose, retry }: Picker,
  page: Document,
) {
  return frame(
    "list",
    listTitle,
    html`<section class="card projects-print-uploads-panel" aria-label="Uploads">
      ${
        uploads.length
          ? html`<ul class="projects-print-uploads-list">${uploads.map(
              (upload) => html`<li>
          ${uploadLink(printUploadAddress(upload.id), upload.original.file_name, page)}
          <p class="projects-print-uploads-note">${status(upload)}</p>
        </li>`,
            )}</ul>`
          : html`<p>No print uploads yet.</p>`
      }
      ${send ? progress(send, retry) : nothing}
      <input hidden type="file" aria-label="Sliced file" accept=".gcode,.bgcode,.3mf" @change=${select}>
      ${action("Upload a file", choose, send?.pending)}
    </section>${aside("Only yours", "Only you can see these uploads. Uploading does not add a job or start a print.")}`,
    page,
  );
}

export function failure(signIn: boolean, retry: () => void, path: string, page: Document) {
  return frame(
    path === PRINT_UPLOADS ? "list" : "detail",
    listTitle,
    html`<section class="card projects-print-uploads-panel">
      ${
        signIn
          ? uploadBanner("Sign in to see your print uploads.", "sign_in_required")
          : uploadBanner("Couldn't load your print uploads.", "load_failed")
      }
      ${action("Try again", retry)}
    </section>`,
    page,
  );
}

export function missing(page: Document) {
  return frame(
    "detail",
    detailTitle,
    html`<section class="card projects-print-uploads-panel" data-missing>
      <h2 class="projects-print-uploads-heading">This upload isn't available</h2>
      <p class="projects-print-uploads-note">It may belong to someone else or may have been removed. Nothing more is shown.</p>
      ${uploadLink(PRINT_UPLOADS, "Back to Print uploads", page)}
    </section>`,
    page,
  );
}

function progress({ attempt: { file }, pending, error }: Send, retry: () => void) {
  if (!error) return html`<p role="status">${pending ? `Uploading ${file.name}…` : `Uploaded ${file.name}.`}</p>`;
  const refused = error instanceof UploadRefused;
  const message = refused ? `${file.name} wasn't uploaded.` : `Upload didn't finish. ${file.name} wasn't queued.`;
  return html`${uploadBanner(`${message} ${error.message}`, refused ? "refused" : "unfinished")}
    ${refused ? nothing : action("Upload again", retry, false, true)}`;
}
