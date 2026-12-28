import { nothing, svg } from "lit";
import { githubMark, nozzle, spectrum } from "../../../../shared/web/src/brand-mark";
import { helpBook } from "../../../../shared/web/src/help-icon";

const printer = "M3.5 2.5h13v15h-13zM3.5 5.5h13M6 5.5v2l4 3 4-3v-2M6 15.5v-2h8v2H6Zm-2.5 0h13";
const spool =
  "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-5.5 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM10 4.5v3m0 5v3M4.5 10h3m5 0h3M10 18h8";
const queue = "M4 5h12M4 10h12M4 15h8";
const bolt =
  "M3.3 11.7a.8.8 0 0 1-.6-1.4l8.2-8.5a.4.4 0 0 1 .7.4L10 7.2a.8.8 0 0 0 .8 1.1h5.9a.8.8 0 0 1 .6 1.4l-8.2 8.5a.4.4 0 0 1-.7-.4l1.5-5a.8.8 0 0 0-.7-1.1H3.3Z";
const layers = "m2 6 8-4 8 4-8 4-8-4Zm0 4 8 4 8-4M2 14l8 4 8-4";

export const destinationIcons: Readonly<Record<string, string>> = {
  "/": printer,
  "/printers/queue": queue,
  "/printers/maintenance": "m10 5 5 5M2 16 12 6V3l4-2-1 4 4-1-2 4h-3L4 18l-2-2Z",
  "/printers/parts": "m6 4 4-2 8 4v8l-8 4-8-4V6l4-2ZM2 6l8 4M6 4l8 4m4-2-4 2m-4 10v-8m0 0 4-2",
  "/printers/timelapses": "m13 9 5-3v8l-5-3M2 5h11v10H2V5Z",
  "/filament/spools": spool,
  "/filament/catalog": "M2 2h6v6H2V2Zm10 0h6v6h-6V2ZM2 12h6v6H2v-6Zm10 0h6v6h-6v-6Z",
  "/filament/places": "M10 18C5.3 13.3 3 10 3 8a7 7 0 0 1 14 0c0 2-2.3 5.3-7 10Zm2-10a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  "/automations": bolt,
  "/workspace/library":
    "M2 6V4.5A1.5 1.5 0 0 1 3.5 3H8l2 2h6.5A1.5 1.5 0 0 1 18 6.5v8A1.5 1.5 0 0 1 16.5 16h-13A1.5 1.5 0 0 1 2 14.5V6ZM2 8h16",
  "/workspace/designs": layers,
  "/workspace/discover": "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-5-3-1.5 4.5L7 13l1.5-4.5L13 7Z",
  "/workspace/cad": "m10 2 7 4v8l-7 4-7-4V6l7-4ZM3 6l7 4 7-4m-7 4v8",
  "/workspace/slicer": layers,
  "/production": queue,
  "/help": helpBook,
  "/settings":
    "m8 2-.5 2.2-1.2.7-2.2-.7-1.8 3.1L4 8.8v1.4l-1.7 1.5 1.8 3.1 2.2-.7 1.2.7L8 17h3.6l.5-2.2 1.2-.7 2.2.7 1.8-3.1-1.7-1.5V8.8l1.7-1.5-1.8-3.1-2.2.7-1.2-.7-.5-2.2H8Zm4.5 7.5a2.7 2.7 0 1 1-5.4 0 2.7 2.7 0 0 1 5.4 0Z",
};

export function sidebarIcon(path: string) {
  return svg`<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d=${path} fill=${path === bolt ? "currentColor" : nothing} /></svg>`;
}

const groupIcons: Readonly<Partial<Record<string, string>>> = { printers: printer, filament: spool, workspace: layers };

export function navigationGroupIcon(id: string) {
  return sidebarIcon(groupIcons[id] ?? "M2 5h6l2 2h8v9H2V5Z");
}

export const mark = svg`
  <svg class="sidebar-mark" viewBox="0 0 48 49" fill="none" aria-hidden="true" focusable="false">
    ${spectrum.map(([color, path]) => svg`<path d=${path} style=${`fill: var(--spectrum-${color})`} />`)}
    <path d=${nozzle} fill="currentColor" />
    <rect x="18.225" width="11.55" height="6.3" rx="1.68" fill="currentColor" />
  </svg>`;

export const github = svg`
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d=${githubMark} />
  </svg>`;
