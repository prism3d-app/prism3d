import { html, nothing } from "lit";
import { buddyIp } from "../../../camera/buddy";
import { connectModel } from "../../../fleet-data/fleet-printer";
import type { PrinterModel } from "../../../fleet-data/printers";
import { locationMaxLength } from "../local-api";
import { typeOf } from "../printer-types";
import { checked, field, inputValue } from "../view";
import type { Enrollment } from "./api";
import type { Passed } from "./results";

type LocalSetup = {
  kind: "workshop";
  address: string;
  token: string;
  model: string;
  name: string;
  location: string;
  camera: string;
};
type Setup = { kind: "personal"; camera: string } | LocalSetup;
type SetupEdit = (current: Setup) => Setup;
export type PrinterDraft = {
  name: string;
  location: string;
  setup: Setup;
};

export function draft({ name }: Passed): PrinterDraft {
  return { name, location: "", setup: { kind: "personal", camera: "" } };
}

const privateIpHint = "Enter the camera’s private IPv4 address, for example 192.168.1.72.";
const sharedCameraHint = "Enter an HTTP(S), RTSP(S) camera URL or the Buddy3D camera’s private IPv4 address.";

function sharedCamera(value: string) {
  const ip = buddyIp(value);
  if (ip) return `rtsp://${ip}/live`;
  // The service checks reachability policy and the saved camera format.
  return /^(https?|rtsps?):\/\//i.test(value) && URL.canParse(value) ? value : null;
}

function cameraAddress(setup: Setup) {
  const address = setup.camera.trim();
  if (!address) return "";
  return setup.kind === "workshop" ? sharedCamera(address) : buddyIp(address);
}

export function enrollment(printer: Passed, { name, location, setup }: PrinterDraft): Enrollment | undefined {
  const { id, organization_id, proof, local } = printer;
  const base = { id, organization_id, proof, name: name.trim(), location: location.trim() || null };
  const camera = cameraAddress(setup);
  if (!base.name || camera === null) return undefined;
  if (setup.kind === "personal") return { ...base, ...personalSetup(local, camera) };
  if (local) return undefined;
  const workshop = workshopLink(setup, camera);
  return workshop ? { ...base, local: workshop } : undefined;
}

function personalSetup(local: Passed["local"], camera: string) {
  return { ...(local && { local_id: local.id }), ...(camera && { buddy_camera: camera }) };
}

function workshopLink(setup: LocalSetup, camera: string): Enrollment["local"] {
  const address = setup.address.trim();
  const token = setup.token.trim();
  const name = setup.name.trim();
  const { model } = setup;
  if (!address || !token || !name || !model) return undefined;
  return {
    address,
    model,
    token,
    name,
    location: setup.location.trim() || null,
    share_with_workshop: true,
    ...(camera && { camera }),
  };
}

type SetupFieldOptions = {
  id: string;
  printer: Passed;
  models: PrinterModel[];
  setup: Setup;
  edit(change: SetupEdit): void;
};

export function printerFields(
  id: string,
  printer: Passed,
  item: PrinterDraft,
  models: PrinterModel[] | undefined,
  edit: (change: (item: PrinterDraft) => PrinterDraft) => void,
) {
  return html`<fieldset class="printers-editor-identity">
    <legend class="printers-editor-legend">${printer.name}${printer.organization_id ? ` · Organization · ${printer.organization_id}` : ""}</legend>
    ${printer.local ? html`<strong>Link to ${printer.local.name}</strong>` : nothing}
    ${field(id, {
      label: "Printer name",
      name: "name",
      required: true,
      maxlength: 256,
      value: item.name,
      input: ({ value }) => edit((item) => ({ ...item, name: value })),
    })}
    ${field(id, {
      label: "Location (optional)",
      name: "location",
      maxlength: locationMaxLength,
      value: item.location,
      input: ({ value }) => edit((item) => ({ ...item, location: value })),
    })}
    ${
      models
        ? setupFields({
            id,
            printer,
            models,
            setup: item.setup,
            edit: (change) => edit((item) => ({ ...item, setup: change(item.setup) })),
          })
        : nothing
    }
  </fieldset>`;
}

function setupFields(options: SetupFieldOptions) {
  const { id, models, setup, edit } = options;
  const shared = setup.kind === "workshop";
  return html`${sharingChoice(options)}
    ${shared ? workshopFields(id, models, setup, edit) : nothing}
    ${cameraField(id, setup, edit)}`;
}

function sharingChoice({ id, printer, models, setup, edit }: SetupFieldOptions) {
  if (printer.local) return nothing;
  return html`<label class="printers-editor-check-label">
    <input type="checkbox" class="printers-editor-check" .checked=${setup.kind === "workshop"} ?disabled=${!models.length}
      aria-describedby=${`${id}-sharing`} @change=${(event: Event) => {
        // Changing the audience never copies an address between private and shared setup.
        const share = checked(event);
        edit(() => (share ? newWorkshopSetup(printer, models) : { kind: "personal", camera: "" }));
      }}>Add PrusaLink and share with the workshop
    </label>
    <p id=${`${id}-sharing`} class="printers-editor-hint" data-audience="workshop">
      ${
        models.length
          ? "Share local printer status, jobs and any camera below. Your Prusa Connect account stays private."
          : "PrusaLink models aren’t available. You can still add the printer to your profile."
      }
    </p>`;
}

function cameraField(id: string, setup: Setup, edit: SetupFieldOptions["edit"]) {
  const shared = setup.kind === "workshop";
  const invalid = cameraAddress(setup) === null;
  return field(id, {
    label: shared ? "Camera URL or Buddy3D IP (optional)" : "Buddy3D camera IP (optional)",
    name: shared ? "shared-camera" : "buddy-camera",
    placeholder: "192.168.1.72",
    value: setup.camera,
    autocomplete: "off",
    invalid,
    hint: shared
      ? sharedCameraHint
      : invalid
        ? privateIpHint
        : "Use the camera’s own Wi-Fi address. The feed is private to your profile and uses unencrypted local RTSP.",
    input: ({ value }) => edit((current) => ({ ...current, camera: value })),
  });
}

function newWorkshopSetup(printer: Passed, models: PrinterModel[]): LocalSetup {
  const match = connectModel(printer.model, models).id;
  return {
    kind: "workshop",
    name: "",
    location: "",
    model: models.some(({ id }) => id === match) ? match : "",
    token: "",
    address: "",
    camera: "",
  };
}

function workshopFields(id: string, models: PrinterModel[], setup: LocalSetup, edit: SetupFieldOptions["edit"]) {
  const type = typeOf("prusalink");
  const set = (key: Exclude<keyof LocalSetup, "kind">, value: string) =>
    edit((current) => (current.kind === "workshop" ? { ...current, [key]: value } : current));
  return html`
    ${field(id, {
      label: "PrusaLink address",
      name: "local-address",
      value: setup.address,
      placeholder: type?.address.placeholder,
      hint: "Use HTTPS if available. A bare address uses HTTP with Digest authentication on a trusted network.",
      required: true,
      input: ({ value }) => set("address", value),
    })}
    ${field(id, {
      label: "PrusaLink API key",
      name: "local-token",
      value: setup.token,
      hint: type?.key.hint,
      secret: true,
      required: true,
      input: ({ value }) => set("token", value),
    })}
    <label class="printers-editor-field">Model
      <select class="printers-editor-input" required @change=${(event: Event) => set("model", inputValue(event))}>
        <option value="" disabled ?selected=${!setup.model}>Choose a model</option>
        ${models.map(({ id, name }) => html`<option value=${id} ?selected=${setup.model === id}>${name}</option>`)}
      </select>
    </label>
    ${field(id, {
      label: "Shared name",
      name: "shared-name",
      value: setup.name,
      required: true,
      maxlength: 256,
      input: ({ value }) => set("name", value),
    })}
    ${field(id, {
      label: "Shared location (optional)",
      name: "shared-location",
      value: setup.location,
      maxlength: locationMaxLength,
      input: ({ value }) => set("location", value),
    })}
  `;
}

export type Receipt = Pick<Enrollment, "name" | "location" | "organization_id"> & {
  workshop: { name: string; location: string | null; camera: boolean } | null;
  privateCamera: boolean;
};

export function receipt({ name, location, organization_id, local, buddy_camera }: Enrollment): Receipt {
  return {
    name,
    location,
    organization_id,
    workshop: local ? { name: local.name, location: local.location, camera: Boolean(local.camera) } : null,
    privateCamera: Boolean(buddy_camera),
  };
}
