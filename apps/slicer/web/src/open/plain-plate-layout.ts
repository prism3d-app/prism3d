import { type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import type { Project } from "../import/plates";

export const membersPath = "metadata/model_settings.config";
export const bedPath = "metadata/project_settings.config";

const plateFields = new Set(["plater_id", "plater_name"]);
const memberFields = new Set(["object_id", "instance_id"]);
const elements = ["", "config", "plate", "model_instance"];

function memberTag(tag: QualifiedTag, depth: number, parent: string | undefined) {
  if (tag.uri !== "") return false;
  if (tag.local !== "metadata") {
    return (
      tag.local === elements[depth] &&
      (depth === 1 || parent === elements[depth - 1]) &&
      Object.keys(tag.attributes).length === 0
    );
  }
  const fields = depth === 3 ? plateFields : depth === 4 ? memberFields : undefined;
  if (!fields || parent !== elements[depth - 1] || Object.keys(tag.attributes).length !== 2) return false;
  const { key, value } = tag.attributes;
  return key?.uri === "" && value?.uri === "" && fields.has(key.value);
}

/** Permit only the layout data used to choose occurrences and translate their plate coordinates.
 * The checked core model, not this metadata, is used to make the uploaded archive.
 */
export function plainPlateLayout({ source, plates, bed, settings, warnings }: Project) {
  const membership = source.metadata.get(membersPath);
  if (!membership || plates.length < 2 || !bed) return false;
  if (settings.size !== 1 || !settings.has("printable_area")) return false;
  if (warnings.some(({ kind }) => kind === "settings" || kind === "layout")) return false;
  let plain = true;
  const ancestry: string[] = [];
  const reader = xmlReader(membership.path, {
    open(tag, depth) {
      if (!plain) return;
      plain = memberTag(tag, depth, ancestry[depth - 1]);
      ancestry[depth] = tag.local;
    },
    text(text) {
      plain &&= text.trim() === "";
    },
  });
  reader.write(membership.bytes);
  reader.end();
  return plain;
}
