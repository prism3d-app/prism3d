import { expect, type Page, test } from "@playwright/test";
import { leavePrompt } from "./leave-prompt";
import { samePage } from "./same-page";
import { groupLink, workspaceButton, workspaceLink } from "./shell-navigation";
import { signIn } from "./sign-in";

const draftName = "Bench printer";

/** Help, then Printers with a printer that is not saved yet. */
async function addingPrinter(page: Page) {
  await signIn(page);
  await page.goto("/help");
  const same = samePage(page);
  await (await groupLink(page.getByRole("complementary"), "Printers", "All printers")).click();
  await page.getByRole("button", { name: "Add printer" }).first().click();
  const name = page.getByLabel("Printer name");
  await name.fill(draftName);
  return { name, same };
}

test("Workspace opens over an unsaved draft, and only the Library link asks before leaving", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { name, same } = await addingPrinter(page);
  const { prompt, stay, leave, answer } = leavePrompt(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  const trigger = workspaceButton(nav);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(prompt).toHaveCount(0);
  await expect(name).toHaveValue(draftName);
  await expect(page).toHaveURL("/");

  const library = nav.getByRole("link", { name: "Library", exact: true });
  await library.click();
  await expect(stay).toBeFocused();
  await expect(prompt).toHaveCSS("width", "432px");
  await page.keyboard.press("Tab");
  await expect(leave).toBeFocused();
  await page.mouse.click(5, 5);
  await expect(prompt).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await expect(library).toBeFocused();
  await expect(name).toHaveValue(draftName);
  await expect(page).toHaveURL("/");

  await library.press("Enter");
  await answer("Leave without saving");
  await expect(page).toHaveURL("/workspace/library");
  await expect(page.getByRole("main")).toBeFocused();
  await expect(name).toHaveCount(0);
  same();
});

test("Back and Forward ask at the editor's address, and leave for the page the person chose", async ({ page }) => {
  const { name, same } = await addingPrinter(page);
  const { prompt, stay, answer } = leavePrompt(page);
  await name.focus();
  await page.goBack();
  await expect(stay).toBeFocused();
  await expect(page).toHaveURL("/");
  await answer("Stay");
  await expect(name).toBeFocused();
  await expect(name).toHaveValue(draftName);
  await page.goBack();
  await answer("Leave without saving");
  await expect(page).toHaveURL("/help");
  await expect(page.getByRole("heading", { name: "Help", level: 1 })).toBeVisible();

  await page.goForward();
  await expect(page).toHaveURL("/");
  await expect(name).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL("/help");
  await expect(prompt).toHaveCount(0);
  same();
});

test("reloading shows the browser's warning, and signing out does not wait for it", async ({ page }) => {
  const { name } = await addingPrinter(page);
  const warned = page.waitForEvent("dialog");
  await page.evaluate(() => {
    setTimeout(() => location.reload());
  });
  const warning = await warned;
  expect(warning.type()).toBe("beforeunload");
  await warning.dismiss();
  await expect(name).toHaveValue(draftName);

  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.accept();
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(name).toHaveCount(0);
  expect(dialogs).toEqual([]);
});

test("the phone menu asks too, and nothing asks once the changes are cleared", async ({ page }) => {
  const { name } = await addingPrinter(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const { prompt, answer } = leavePrompt(page);
  const openLibrary = async () => {
    await page.getByRole("button", { name: "Menu", exact: true }).click();
    await (await workspaceLink(page.getByRole("navigation", { name: "Main" }), "Library")).click();
  };
  await openLibrary();
  await expect(prompt).toHaveCSS("width", "358px");
  await expect(prompt).toBeInViewport({ ratio: 1 });
  await answer("Stay");
  await name.fill("");
  await openLibrary();
  await expect(page).toHaveURL("/workspace/library");
  await expect(prompt).toHaveCount(0);
});
