import { type QualifiedTag, xmlReader } from "@prism3d/shared/model-xml";
import type { Project } from "../import/plates";

export const membersPath = "metadata/model_settings.config";
export const bedPath = "metadata/project_settings.config";

const fieldsAtDepth: ReadonlyMap<number, ReadonlySet<string>> = new Map([
  [3, new Set(["plater_id", "plater_name"])],
  [4, new Set(["object_id", "instance_id"])],
]);
const elements = ["", "config", "plate", "model_instance"];

function layoutField(tag: QualifiedTag, depth: number) {
  if (Object.keys(tag.attributes).length !== 2) return false;
  const { key, value } = tag.attributes;
  return key?.uri === "" && value?.uri === "" && fieldsAtDepth.get(depth)?.has(key.value) === true;
}

function memberTag(tag: QualifiedTag, depth: number, parent: string | undefined) {
  if (tag.uri !== "" || (depth > 1 && parent !== elements[depth - 1])) return false;
  if (tag.local === "metadata") return layoutField(tag, depth);
  return tag.local === elements[depth] && Object.keys(tag.attributes).length === 0;
}

function layoutMembership({ source, plates, bed, settings, warnings }: Project) {
  if (plates.length < 2 || !bed || settings.size !== 1 || !settings.has("printable_area")) return undefined;
  if (warnings.some(({ kind }) => kind === "settings" || kind === "layout")) return undefined;
  return source.metadata.get(membersPath);
}

/** Permit only the layout data used to choose occurrences and translate their plate coordinates.
 * The checked core model, not this metadata, is used to make the uploaded archive.
 */
export function plainPlateLayout(project: Project) {
  const membership = layoutMembership(project);
  if (!membership) return false;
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
