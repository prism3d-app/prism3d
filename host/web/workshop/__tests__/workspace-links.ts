import { fireEvent, screen, within } from "@testing-library/dom";

export async function workspaceLink(name: "Library" | "Discover") {
  return groupLink("Workspace", name);
}

export async function groupLink(group: "Workspace" | "Printers" | "Filament", name: string) {
  const navigation = within(await screen.findByRole("navigation", { name: "Main" }));
  const open = navigation.queryByRole("link", { name });
  if (open) return open;
  fireEvent.click(navigation.getByRole("button", { name: group }));
  return navigation.findByRole("link", { name });
}
