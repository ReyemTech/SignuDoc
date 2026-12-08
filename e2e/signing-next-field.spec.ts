import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

const SIGNER_EMAIL = "next.field@example.com";

test("assigned fields navigate across pages and set the position for Next field", async ({
  browser,
  page,
}, testInfo) => {
  await test.step("the sender places one signature field on each page", async () => {
    await signInAsAdministrator(page);

    const pdfPath = await writeSamplePdf(testInfo.outputPath("next-field.pdf"));

    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("Next field navigation");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

    await page.getByLabel("Signer 1 name").fill("Nora Navigation");
    await page.getByLabel("Signer 1 email").fill(SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);

    for (const pageNumber of [1, 2]) {
      if (pageNumber === 2) {
        await page.getByRole("button", { name: "Next page" }).click();
      }

      await page
        .getByRole("button", { exact: true, name: "Signature" })
        .click();
      const placementTarget = page.getByLabel(
        `Place Signature on page ${String(pageNumber)}`,
      );
      const box = await placementTarget.boundingBox();

      expect(box).not.toBeNull();
      await placementTarget.click({
        position: { x: box!.width * 0.3, y: box!.height * 0.65 },
      });
      await expect(page.getByRole("status")).toHaveText("Saved");
    }

    await page.getByRole("button", { exact: true, name: "Number" }).click();
    const numberTarget = page.getByLabel("Place Number on page 2");
    const numberBox = await numberTarget.boundingBox();

    expect(numberBox).not.toBeNull();
    await numberTarget.click({
      position: { x: numberBox!.width * 0.55, y: numberBox!.height * 0.65 },
    });
    await expect(page.getByRole("status")).toHaveText("Saved");
    await page
      .getByRole("button", { exact: true, name: "Optional" })
      .filter({ visible: true })
      .click();

    await page.getByRole("button", { exact: true, name: "Text" }).click();
    const optionalTextTarget = page.getByLabel("Place Text on page 2");
    const optionalTextBox = await optionalTextTarget.boundingBox();

    expect(optionalTextBox).not.toBeNull();
    await optionalTextTarget.click({
      position: {
        x: optionalTextBox!.width * 0.7,
        y: optionalTextBox!.height * 0.65,
      },
    });
    await expect(page.getByRole("status")).toHaveText("Saved");
    await page
      .getByRole("button", { exact: true, name: "Optional" })
      .filter({ visible: true })
      .click();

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

  const invitation = await waitForEmail({
    template: "signing_invitation",
    to: SIGNER_EMAIL,
  });
  const signerContext = await browser.newContext({
    reducedMotion: "reduce",
    viewport: { height: 900, width: 900 },
  });
  const signerPage = await signerContext.newPage();

  await signerPage.goto(extractLink(invitation.text, "/sign/"));

  const consent = signerPage.getByRole("dialog", { name: "Before you sign" });

  await consent
    .getByRole("checkbox", {
      name: "I agree to use electronic records and signatures",
    })
    .check();
  await consent.getByRole("button", { name: "Agree and continue" }).click();
  await expect(consent).toBeHidden();

  const nextField = signerPage.getByRole("button", {
    name: /Go to next required field/,
  });
  const signatureField = signerPage.getByRole("button", {
    exact: true,
    name: "Signature",
  });
  const firstFieldRow = signerPage.getByRole("button", {
    name: /^Signature · Page 1 /,
  });
  const secondFieldRow = signerPage.getByRole("button", {
    name: /^Signature · Page 2 /,
  });
  const optionalNumber = signerPage.getByLabel("Number");
  const optionalNumberRow = signerPage.getByRole("button", {
    name: /^Number · Page 2 /,
  });
  const signatureDialog = signerPage.getByRole("dialog", {
    name: "Add your signature",
  });

  await expect(signerPage.getByText("Page 1 of 2")).toBeVisible();
  await expect(secondFieldRow).toHaveAccessibleName(
    /Signature · Page 2.*Required/,
  );
  await secondFieldRow.click();
  await expect(signerPage.getByText("Page 2 of 2")).toBeVisible();
  await expect(
    signerPage
      .getByRole("img", { name: "Rendered PDF page 2" })
      .locator("canvas"),
  ).toHaveCSS("opacity", "1");
  await expect(signatureField).toBeFocused();
  await expect(signatureField).toBeInViewport();
  await expect(secondFieldRow).toHaveAccessibleName(/Current field/);
  await expect(signatureDialog).toBeHidden();

  await expect(nextField).toHaveAccessibleName(/2 remaining/);
  await nextField.click();
  await expect(signerPage.getByText("Page 1 of 2")).toBeVisible();
  await expect(signatureField).toBeFocused();
  await signatureField.press("Enter");

  await signatureDialog.getByLabel("Type signature").fill("Nora Navigation");
  await signatureDialog
    .getByRole("button", { name: "Apply signature" })
    .click();
  await expect(signerPage.getByText("Page 1 of 2")).toBeVisible();
  await expect(signatureField).toBeFocused();
  await expect(firstFieldRow).toHaveAccessibleName(
    /Signature · Page 1.*Nora Navigation.*Complete/,
  );

  for (const key of ["Enter", "Space"]) {
    await firstFieldRow.press(key);
    await expect(signatureField).toBeFocused();
    await expect(signatureField).toHaveText("Nora Navigation");
    await expect(signatureDialog).toBeHidden();
  }

  await nextField.click();
  await expect(signerPage.getByText("Page 2 of 2")).toBeVisible();
  await expect(signatureField).toBeFocused();
  await signatureField.press("Enter");
  await expect(nextField).toBeDisabled();
  await optionalNumber.fill("not a number");
  await expect(nextField).toHaveAccessibleName(/1 remaining/);
  await expect(optionalNumberRow).toHaveAccessibleName(/Fix this/);
  await nextField.click();
  await expect(optionalNumber).toBeFocused();
  await optionalNumber.fill("");
  await expect(
    signerPage.getByText("All required fields complete"),
  ).toBeVisible();
  await expect(nextField).toBeDisabled();

  await signerContext.close();
});
