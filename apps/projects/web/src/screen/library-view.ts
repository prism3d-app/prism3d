import type { Project } from "./library";
import type { ProjectOrganization } from "./project-organization";
import { projectSource } from "./project-presentation";

export const librarySorts = { recent: "Recently updated", title: "Title A–Z" };
export type LibraryLayout = "gallery" | "list";
export type LibraryFilters = Readonly<{
  sort: keyof typeof librarySorts;
  stage: NonNullable<ProjectOrganization["stage"]> | "all" | "unset";
  priority: ProjectOrganization["priority"] | "all";
  status: ProjectOrganization["status"] | "all";
}>;

export type LibraryView = Readonly<{
  query: string;
  layout: LibraryLayout;
  filters: LibraryFilters;
}>;

export const defaultLibraryView: LibraryView = {
  query: "",
  layout: "gallery",
  filters: { sort: "recent", stage: "all", priority: "all", status: "all" },
};

const titles = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

export function clearLibraryFilters({ sort }: LibraryFilters): LibraryFilters {
  return { ...defaultLibraryView.filters, sort };
}

export function hasLibraryFilters({ stage, priority, status }: LibraryFilters) {
  return stage !== "all" || priority !== "all" || status !== "all";
}

function matchesQuery({ title, creator, license, source_url }: Project, needle: string) {
  const site = source_url ? projectSource(source_url).name : undefined;
  return [title, creator, license, source_url, site].some((value) => value?.toLowerCase().includes(needle));
}

function matchesFilters(project: Project, { stage, priority, status }: LibraryFilters) {
  const now = project.organization;
  return (
    (stage === "all" || stage === (now.stage ?? "unset")) &&
    (priority === "all" || priority === now.priority) &&
    (status === "all" || status === now.status)
  );
}

export function libraryResults(projects: readonly Project[], query: string, filters: LibraryFilters) {
  const needle = query.trim().toLowerCase();
  const matches = projects.filter((project) => matchesFilters(project, filters) && matchesQuery(project, needle));
  // The service supplies the recent-activity order, including the order of tied titles.
  return filters.sort === "title" ? matches.toSorted((a, b) => titles.compare(a.title, b.title)) : matches;
}
