import { expect, test } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator.

const SIGNER_EMAIL = "yani.yesno@example.com";

test("a Yes/No question places two radio buttons, and the signer picks exactly one", async ({
  browser,
  page,
}, testInfo) => {
  await test.step("one click places a required Yes and No pair", async () => {
    await signInAsAdministrator(page);

    const pdfPath = await writeSamplePdf(testInfo.outputPath("yes-no.pdf"));

    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("A Yes/No question");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

    await page.getByLabel("Signer 1 name").fill("Yani Yesno");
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
    await place("Yes/No", 0.15, 0.3);

    const yes = page.getByRole("button", {
      exact: true,
      name: "Yani Yesno · Radio button: Yes",
    });
    const no = page.getByRole("button", {
      exact: true,
      name: "Yani Yesno · Radio button: No",
    });

    await expect(yes).toBeVisible();
    await expect(no).toBeVisible();

    // "No" sits on the same line, to the right of "Yes".
    const yesBox = await yes.boundingBox();
    const noBox = await no.boundingBox();

    expect(Math.abs(yesBox!.y - noBox!.y)).toBeLessThan(2);
    expect(noBox!.x).toBeGreaterThan(yesBox!.x + yesBox!.width);

    // "Yes" is selected, and the group is ready to send as it is.
    await expect(
      page.getByRole("textbox", { name: "What this button means" }),
    ).toHaveValue("Yes");
    await expect(
      page
        .getByText("2 buttons in this group. The signer picks one.")
        .filter({ visible: true }),
    ).toBeVisible();
    await expect(page.getByText("3 fields placed").first()).toBeVisible();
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

  await test.step("the signer must answer, and one answer is enough", async () => {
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

    // The signature and the question; the two buttons are one question.
    await expect(signer.getByText("2 required remaining")).toBeVisible();
    await signer
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signer
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await expect(signer.getByRole("button", { name: "Finish" })).toBeDisabled();

    await signer.getByRole("radio", { name: "No" }).click();
    await signer.getByRole("radio", { name: "Yes" }).click();
    await expect(signer.getByRole("radio", { name: "No" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(signer.getByRole("radio", { name: "Yes" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await signer.getByRole("button", { name: "Finish" }).click();
    await signer
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    await expect(signer).toHaveURL(/\/sign\/[^/]+\/done/);
    await context.close();
  });
});
