import type { RequestContext, Resource } from "@prism3d/shared/runtime";
import { LibraryReadError, projectsOwner, readProjectJson } from "./owner";
import { isOrganization, type ProjectOrganization } from "./project-organization";
import { presentProject } from "./project-presentation";
import { importScopeHeader } from "./upload";

export { LibraryReadError } from "./owner";

export type Project = {
  id: string;
  title: string;
  organization: ProjectOrganization;
  source_url: string | null;
  kind?: "source" | "mesh" | "exchange" | "print" | null | undefined;
  creator: string | null;
  license: string | null;
  file_name: string | null;
  file_count?: number;
  revision_id: string | null;
  original?: { file_name: string; size: number; sha256: string } | undefined;
  location_id: string;
  location_revision: string;
  location_name: string;
  can_move: boolean;
  details?: {
    description?: string | null;
    profile_title?: string | null;
    file_size?: number | null;
    plate_count?: number | null;
    has_cover?: boolean | null;
  } | null;
  details_pending?: boolean;
  discovery?: ProjectDiscovery | null;
};

export type ProjectDiscovery = {
  title?: string | null;
  snippet?: string | null;
  thumbnail_url?: string | null | undefined;
};

export type Library = {
  importScope?: string | undefined;
  storage_configured: boolean;
  projects: Project[];
  inboxes?: string[];
};

export type StorageLocation = {
  id: string;
  name: string;
  kind: "bundled" | "managed" | "external" | "filesystem";
  is_default: boolean;
  available: boolean;
};

export const projectApi = (id: string) => `library/${encodeURIComponent(id)}`;
export const coverPath = (id: string) => `${projectApi(id)}/cover`;

export function projectDownload(
  { id, revision_id }: { id: string; revision_id: string },
  kind: "original" | "rebuilt",
) {
  const endpoint = kind === "original" ? "original" : "download";
  return `${projectApi(id)}/revisions/${encodeURIComponent(revision_id)}/${endpoint}`;
}

/** With extensions, only projects containing a matching file. */
export function libraryResource(extensions?: readonly string[]): Resource<Library> {
  const extension = extensions?.join(",");
  const path = extension === undefined ? "library" : `library?extension=${encodeURIComponent(extension)}`;
  return {
    owner: projectsOwner,
    key: extension === undefined ? ["library"] : ["library", { extension }],
    staleTime: 0,
    async read({ request, session }) {
      if (session.access.role === "guest") throw new LibraryReadError(401);
      const response = await request(path);
      if (!response.ok) throw new LibraryReadError(response.status);
      const library: Library = await response.json();
      const importScope = response.headers.get(importScopeHeader) ?? undefined;
      return { ...library, importScope, projects: library.projects.map(presentProject) };
    },
  };
}

export function projectResource(id: string): Resource<Project> {
  const path = projectApi(id);
  return {
    owner: projectsOwner,
    key: ["project", id],
    staleTime: 0,
    async read(context) {
      if (context.session.access.role === "guest") throw new LibraryReadError(401);
      return presentProject(await readProjectJson<Project>(context, path));
    },
  };
}

export function destinationsResource(): Resource<StorageLocation[]> {
  return {
    owner: projectsOwner,
    key: ["storage", "destinations"],
    read: readDestinations,
  };
}

export async function readDestinations(context: RequestContext, signal?: AbortSignal) {
  const response = await context.request("storage/destinations", { signal: signal ?? null });
  if (!response.ok) throw new LibraryReadError(response.status);
  const { locations }: { locations: StorageLocation[] } = await response.json();
  return locations.map(({ id, name, kind, is_default, available }) => ({ id, name, kind, is_default, available }));
}

export function errorMessage(error: unknown, fallback: string) {
  return (typeof error === "string" ? error.trim() : "") || fallback;
}

export function isProject(reply: Partial<Project> | null): reply is Project {
  if (!reply) return false;
  const required = [reply.id, reply.title, reply.location_id, reply.location_revision, reply.location_name];
  return (
    validAnchor(reply) &&
    required.every(isNonEmptyString) &&
    validAttribution(reply) &&
    isOrganization(reply.organization) &&
    typeof reply.can_move === "boolean"
  );
}

function validAnchor({ revision_id, file_name, kind }: Partial<Project>) {
  return revision_id === null
    ? file_name === null && kind === null
    : [revision_id, file_name].every(isNonEmptyString) && kind !== null;
}

/** A write must not replace a complete record with a response that only acknowledges the action. */
export function decodeProject(value: unknown) {
  if (!value || typeof value !== "object" || !isProject(value as Partial<Project>)) return undefined;
  return presentProject(value as Project);
}

function validAttribution({ source_url, creator, license }: Partial<Project>) {
  return (source_url === null || isNonEmptyString(source_url)) && [creator, license].every(isNullableString);
}

export const isNonEmptyString = (value: unknown) => typeof value === "string" && value.length > 0;
export const isNullableString = (value: unknown) => value === null || typeof value === "string";
