import { fireEvent, screen, within } from "@testing-library/dom";

export async function workspaceLink(name: "Library" | "Discover") {
  const navigation = within(await screen.findByRole("navigation", { name: "Main" }));
  const open = navigation.queryByRole("link", { name });
  if (open) return open;
  fireEvent.click(navigation.getByRole("button", { name: "Workspace" }));
  return navigation.findByRole("link", { name });
}
