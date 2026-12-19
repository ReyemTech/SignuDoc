import type { FrameLocator, Page } from "@playwright/test";

export async function finishOrdinarySigning(page: Page | FrameLocator) {
  const finish = page.getByRole("dialog", { name: "Finish signing?" });
  await finish
    .getByRole("checkbox", {
      name: "I agree to use electronic records and signatures",
    })
    .check();
  await finish.getByRole("button", { name: "Finish signing" }).click();
}
