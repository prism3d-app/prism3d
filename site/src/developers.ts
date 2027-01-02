import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readOperations } from "./openapi.ts";

const folder = resolve("../apps/filament/service/api");
export const endpoints = [
  ...readOperations("filament", readFileSync(resolve(folder, "v1.yaml"), "utf8")),
  ...readOperations("spoolman", readFileSync(resolve(folder, "spoolman/spoolman.yaml"), "utf8")),
];

export function endpoint(api: string, id: string) {
  const entry = endpoints.find((item) => item.api === api && item.operationId === id);
  if (!entry) throw new Error(`Missing developer guide operation: ${api}/${id}`);
  return entry;
}

export const authentication = { title: "Authentication", href: "/developers/guides/" };
export const inventory = { title: "Read spool inventory", href: "/developers/guides/inventory/" };
export const compatibility = { title: "Read spools with Spoolman", href: "/developers/guides/spoolman/" };
export const contribute = { title: "How to contribute", href: "/developers/contribute/" };
export const architecture = { title: "How Prism3D works", href: "/developers/architecture/" };
export const filamentCatalog = { title: "Filament catalog", href: "/developers/architecture/filament-catalog/" };
export const destinations = [
  {
    title: "API reference",
    href: endpoint("filament", "getToken").href,
    description: "Operations from the public Filament and Spoolman-compatible OpenAPI descriptions.",
  },
  {
    title: "Integration guides",
    href: authentication.href,
    description: "Authenticate a client and read your spool inventory.",
  },
  {
    title: "Architecture overview",
    href: architecture.href,
    description: "Follow a request from your client to the filament catalog.",
  },
  {
    ...contribute,
    description: "Run Prism3D from source and submit your first change.",
  },
];

export function developerNavigation(current: string) {
  if (current.startsWith(authentication.href)) {
    return [{ label: "Guides", pages: [authentication, inventory, compatibility] }];
  }
  if (current.startsWith(architecture.href)) {
    return [{ label: "Architecture", pages: [architecture, filamentCatalog] }];
  }
  return [];
}

// Contract identity and tag order come from the same operations as the reference pages.
export const apiNavigation = Array.from(Map.groupBy(endpoints, (entry) => entry.api).values(), (pages) => {
  const [contract] = pages;
  if (!contract) throw new Error("Expected a contract with operations");
  return {
    id: contract.api,
    title: contract.apiTitle,
    groups: Array.from(
      Map.groupBy(pages, (entry) => entry.tags[0]),
      ([label, pages]) => ({ label, pages }),
    ),
  };
});
