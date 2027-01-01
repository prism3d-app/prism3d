import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

const provider = {
  id: "a61c6143-5cef-4691-b9b4-a5807e7fad07",
  kind: "openai_compatible",
  shared: true,
  address: "http://fixture.invalid/v1",
  updated_at: "2026-12-30T00:00:00Z",
};

async function extrude(page: Page) {
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  const view = page.getByRole("region", { name: "Design", exact: true });
  await expect(view).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Start sketch" }).press("Enter");
  await page.getByLabel("Width").fill("48");
  await page.getByLabel("Height").fill("28");
  await page.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(view).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch 1 · Rectangle" }).press("Enter");
  await page.getByLabel("Depth", { exact: true }).fill("18 mm");
  await page.getByLabel("Depth", { exact: true }).press("Enter");
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
}

test("CAD Agent fits desktop and laptop, locks edits while waiting, and reviews the change with ordinary Undo", async ({
  page,
}, info) => {
  const release = Promise.withResolvers<void>();
  await userSession(page);
  await page.route("**/api/ai/providers", (route) => route.fulfill({ json: { providers: [provider] } }));
  await page.route(`**/api/ai/providers/${provider.id}/models`, (route) =>
    route.fulfill({
      json: { models: [{ id: "fixture", name: "Fixture", capabilities: { tools: true, streaming: true } }] },
    }),
  );
  await page.route("**/api/ai/cad/turn", async (route) => {
    const body = route.request().postDataJSON();
    const command = /Use cad_command with (\{.+\})\. Keep the step/.exec(body.messages[0]?.text)?.[1];
    if (!command) throw new Error("The selected step was not sent");
    const args = JSON.parse(command.replace("<positive length with units>", "23 mm"));
    await release.promise;
    await route.fulfill({
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify({ type: "done", call: { id: "fixture", name: "cad_command", arguments: args }, usage: null })}\n\n`,
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await extrude(page);
  await page.getByRole("button", { name: "Show agent" }).click();
  const agent = page.getByRole("complementary", { name: "Agent" });
  const settings = agent.getByRole("link", { name: "AI providers" });
  await expect(settings).toHaveCSS("text-decoration-line", "underline");
  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 800 });
    const box = await agent.boundingBox();
    if (!box) throw new Error("Agent panel did not render");
    expect(box.x + box.width).toBeLessThan(width);
    expect(box.width).toBeCloseTo(width === 1440 ? 304 : 276, 0);
    await expect(settings).toBeInViewport({ ratio: 1 });
    await expect(agent.getByRole("button", { name: "Send" })).toBeDisabled();
    if (info.project.name === "chromium")
      await info.attach(`First send at ${width}px`, { body: await page.screenshot(), contentType: "image/png" });
  }
  await agent.getByRole("combobox", { name: "Connection" }).selectOption(provider.id);
  await agent.getByRole("combobox", { name: "Model", exact: true }).selectOption("fixture");
  await agent.getByRole("combobox", { name: "Extrude step" }).selectOption({ label: "2 · Extrude 1" });
  await agent.getByRole("textbox").fill("Make the selected Extrude 23 mm deep.");
  await agent.getByRole("button", { name: "Send" }).press("Enter");
  await expect(agent.getByRole("button", { name: "Stop" })).toBeFocused();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeDisabled();
  await expect(page.getByRole("button", { name: "Measure", exact: true })).toBeEnabled();
  release.resolve();
  await expect(agent.getByText("Extrude 1 · Edited by Agent")).toBeVisible();
  await agent.getByText("Review change").press("Enter");
  await expect(agent.getByText("Extrude depth: 18 mm → 23 mm")).toBeFocused();
  await undo.click();
  await expect(agent.getByText("Extrude 1 · Undone")).toBeVisible();
  await page.getByRole("button", { name: "Extrude 1", exact: true }).press("Enter");
  await expect(page.getByLabel("Depth", { exact: true })).toHaveValue("18 mm");
});
