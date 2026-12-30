import type { ExportFile } from "./write";

export type ExportFormat = ExportFile["format"];

const KEY = "prism3d-cad-export-format";
const formats: readonly ExportFormat[] = ["3mf", "stl", "step"];

/** The format this browser exported last, or 3MF. A browser that keeps nothing always starts on 3MF. */
export function lastFormat(): ExportFormat {
  try {
    const kept = localStorage.getItem(KEY);
    return formats.find((format) => format === kept) ?? "3mf";
  } catch {
    return "3mf";
  }
}

export function rememberFormat(format: ExportFormat) {
  try {
    localStorage.setItem(KEY, format);
  } catch {
    // Storage is off or full. The next export starts on 3MF.
  }
}

/** Hands the file to the browser's own download. */
export function download(document: Document, file: Blob, name: string) {
  const address = URL.createObjectURL(file);
  const link = Object.assign(document.createElement("a"), { href: address, download: name, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has taken the file by the time a task of its own runs.
  setTimeout(() => URL.revokeObjectURL(address));
}
