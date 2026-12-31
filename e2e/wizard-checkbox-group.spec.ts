import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator.

const SIGNER_EMAIL = "cora.checkbox@example.com";

test("a checkbox group asks the signer to tick exactly as many boxes as its rule says", async ({
  browser,
  page,
}, testInfo) => {
  await test.step("the sender groups three checkboxes and asks for exactly two", async () => {
    await signInAsAdministrator(page);

    const pdfPath = await writeSamplePdf(
      testInfo.outputPath("checkbox-group.pdf"),
    );

    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("A checkbox group");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

    await page.getByLabel("Signer 1 name").fill("Cora Checkbox");
    await page.getByLabel("Signer 1 email").fill(SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);
    await expect(
      page.getByRole("img", { name: "Rendered PDF page 1" }),
    ).toBeVisible();

    const place = async (tool: string, x: number, y: number) => {
      await page.getByRole("button", { exact: true, name: tool }).click();

      const target = page.getByLabel(`Place ${tool} on page 1`);
      const box = await target.boundingBox();

      expect(box).not.toBeNull();
      await target.click({
        position: { x: box!.width * x, y: box!.height * y },
      });
    };

    await place("Signature", 0.3, 0.75);
    await place("Checkbox", 0.15, 0.3);

    // The field editor is on the page twice, for narrow and wide screens.
    const visible = <T extends ReturnType<typeof page.getByRole>>(locator: T) =>
      locator.filter({ visible: true });

    await visible(
      page.getByRole("button", { name: "+ Add a box to make a group" }),
    ).click();
    await visible(
      page.getByRole("button", { name: "+ Add a box to this group" }),
    ).click();
    await expect(
      page
        .getByText("3 boxes in this group. Tick at least 1 box.")
        .filter({ visible: true }),
    ).toBeVisible();
    // The group's rule decides whether an answer is needed.
    await expect(
      visible(page.getByRole("button", { exact: true, name: "Optional" })),
    ).toHaveCount(0);

    await visible(
      page.getByRole("combobox", { name: "The signer ticks" }),
    ).selectOption("exactly");
    await visible(
      page.getByRole("combobox", { name: "Number of boxes" }),
    ).selectOption("2");
    await expect(
      page
        .getByText("3 boxes in this group. Tick exactly 2 boxes.")
        .filter({ visible: true }),
    ).toBeVisible();
    await expect(page.getByText("4 fields placed").first()).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Saved");

    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByRole("button", { name: "Send envelope" }).click();

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+$/);
  });

  await test.step("the signer can finish only with exactly two boxes ticked", async () => {
    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: SIGNER_EMAIL,
    });
    const context = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const signer = await context.newPage();

    await signer.goto(extractLink(invitation.text, "/sign/"));

    const consent = signer.getByRole("dialog", { name: "Before you sign" });

    await consent
      .getByRole("checkbox", {
        name: "I agree to use electronic records and signatures",
      })
      .check();
    await consent.getByRole("button", { name: "Agree and continue" }).click();
    await expect(consent).toBeHidden();

    // The signature and the group; the three boxes are one question.
    await expect(signer.getByText("2 required remaining")).toBeVisible();
    await signer
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signer
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();

    const boxes = signer.getByRole("button", {
      exact: true,
      name: "Checkbox. Tick exactly 2 boxes",
    });
    const finish = signer.getByRole("button", { name: "Finish" });

    await expect(boxes).toHaveCount(3);

    await boxes.nth(0).click();
    await expect(signer.getByText("1 required remaining")).toBeVisible();
    await expect(finish).toBeDisabled();

    await boxes.nth(1).click();
    await expect(
      signer.getByText("Tick exactly 2 boxes · 2 ticked"),
    ).toBeVisible();
    await expect(finish).toBeEnabled();

    // A third box is one too many.
    await boxes.nth(2).click();
    await expect(
      signer
        .getByRole("alert")
        .filter({ hasText: "Too many boxes are ticked" }),
    ).toBeVisible();
    await expect(finish).toBeDisabled();

    await boxes.nth(0).click();
    await expect(finish).toBeEnabled();

    await finish.click();
    await signer
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    await expect(signer).toHaveURL(/\/sign\/[^/]+\/done/);
    await context.close();
  });
});
