import { defaultLibraryView, type LibraryView } from "./library-view";
import {
  type ImportContext,
  inLibrary,
  isLibraryList,
  LIBRARY,
  type ProjectNavigation,
  projectPath,
  type ReturnPoint,
  UPLOADS,
} from "./navigation";

export interface Visit {
  path: string;
  address: string;
  entry: string;
  arrived: boolean;
  point?: ReturnPoint | undefined;
  importContext?: ImportContext | undefined;
}

type RememberedPoint = ReturnPoint & { view: LibraryView };

export function visit(page: Document, arrived: boolean): Visit {
  const { pathname, search, hash } = page.location;
  const path = projectPath(pathname, page);
  const entry = page.defaultView?.history.state?.projectEntry;
  return {
    path: path === "" || path === "/index.html" ? LIBRARY : path,
    address: pathname + search + hash,
    entry: entry ?? "initial",
    arrived,
  };
}

export class RouteMemory {
  #positions = new Map<string, RememberedPoint>();
  #scope: string | undefined;
  view = defaultLibraryView;

  move(from: Visit, to: Visit, top: number, navigation?: ProjectNavigation) {
    if (navigation) {
      to.importContext = navigation.importContext;
      this.#remember(from, to, { trigger: navigation.trigger, top, view: this.view });
    }
    const point = this.#positions.get(to.entry);
    to.point = point;
    this.view = point?.view ?? { ...defaultLibraryView, layout: this.view.layout };
  }

  /** In-memory links and choices from the previous identity must not cross an owner scope change. */
  scope(visit: Visit, scope: string) {
    const changed = this.#scope !== undefined && this.#scope !== scope;
    if (changed) {
      this.#positions.clear();
      this.view = defaultLibraryView;
      visit.importContext = undefined;
      visit.point = undefined;
    }
    this.#scope = scope;
    return changed;
  }

  #remember(from: Visit, to: Visit, point: RememberedPoint) {
    if (isLibraryList(from.path) || from.path === UPLOADS) {
      this.#positions.set(from.entry, point);
    }
    if (inLibrary(from.path) && inLibrary(to.path)) {
      const origin = this.#positions.get(from.entry);
      if (origin) this.#positions.set(to.entry, origin);
    }
  }
}
