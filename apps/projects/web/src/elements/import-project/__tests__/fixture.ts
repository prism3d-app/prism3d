import { fixture, listing } from "../../../intake/__tests__/fixtures";
import { element } from "../import-project";

export function open(overrides?: Parameters<typeof fixture>[0], path?: string, bookmark = listing) {
  const api = fixture(overrides, path);
  api.mount("projects-import-project", element, { context: { results: [listing], bookmark }, arrived: true });
  return api;
}
