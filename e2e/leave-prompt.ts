import { expect, type Page } from "@playwright/test";

/** The question the shell asks before an editor's changes are lost. */
export function leavePrompt(page: Page) {
  const prompt = page.getByRole("alertdialog", { name: "Leave without saving?" });
  return {
    prompt,
    stay: prompt.getByRole("button", { name: "Stay" }),
    leave: prompt.getByRole("button", { name: "Leave without saving" }),
    async answer(name: "Stay" | "Leave without saving") {
      await prompt.getByRole("button", { name }).click();
      await expect(prompt).toHaveCount(0);
    },
  };
}
