import { expect, test } from "@playwright/test";
import pg from "pg";

import { e2eDatabaseUrl, e2eRecoveryEnabled } from "../playwright.config";
import { signInAsAdministrator } from "./support/admin-session";
import { finishOrdinarySigning } from "./support/finish-ordinary-signing";
import { drainRecovery, extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator. Every other test signs with the default, agreeing before
// the document opens, so this one puts the default back when it ends.

const SIGNER_EMAIL = "fern.finish@example.com";

async function setConsentAtFinish(value: boolean) {
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });

  await database.connect();

  try {
    await database.query(
      "update public.app_settings set consent_at_finish = $1",
      [value],
    );
  } finally {
    await database.end();
  }
}

test.afterAll(async () => {
  await setConsentAtFinish(false);
});

test("an administrator lets signers agree to electronic records when they finish", async ({
  browser,
  page,
}, testInfo) => {
  let envelopeUrl = "";

  await test.step("the administrator chooses to ask at Finish", async () => {
    await signInAsAdministrator(page);
    await page.goto("/settings");

    const before = page.getByRole("radio", {
      name: /Before they see the document/,
    });
    const atFinish = page.getByRole("radio", {
      name: /When they finish signing/,
    });

    // Asking first is the default.
    await expect(before).toBeChecked();
    await atFinish.check();
    await page
      .getByRole("button", { name: "Save organization settings" })
      .click();
    await expect(page.getByText("Organization settings saved.")).toBeVisible();

    await page.reload();
    await expect(atFinish).toBeChecked();
  });

  await test.step("the sender sends a signature field", async () => {
    const pdfPath = await writeSamplePdf(
      testInfo.outputPath("consent-at-finish.pdf"),
    );

    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("Agree when finishing");
    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);

    await page.getByLabel("Signer 1 name").fill("Fern Finish");
    await page.getByLabel("Signer 1 email").fill(SIGNER_EMAIL);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);

    const placementTarget = page.getByLabel("Place Signature on page 1");

    await page.getByRole("button", { exact: true, name: "Signature" }).click();

    const box = await placementTarget.boundingBox();

    await placementTarget.click({
      position: { x: box!.width * 0.3, y: box!.height * 0.6 },
    });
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
    envelopeUrl = page.url();
  });

  await test.step("the signer reads the document first and agrees in the Finish dialog", async () => {
    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: SIGNER_EMAIL,
    });
    const signerContext = await browser.newContext({
      viewport: { height: 844, width: 390 },
    });
    const signerPage = await signerContext.newPage();

    await signerPage.goto(extractLink(invitation.text, "/sign/"));

    await expect(
      signerPage.getByRole("img", { name: "Rendered PDF page 1" }),
    ).toBeVisible();
    await expect(
      signerPage.getByRole("dialog", { name: "Before you sign" }),
    ).toHaveCount(0);

    await signerPage
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await signerPage
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await signerPage
      .getByRole("button", { exact: true, name: "Finish" })
      .click();

    const finish = signerPage.getByRole("dialog", { name: "Finish signing?" });
    const finishButton = finish.getByRole("button", { name: "Finish signing" });

    await expect(
      finish.getByRole("region", {
        name: "Electronic records and signatures disclosure",
      }),
    ).toBeVisible();
    await expect(finishButton).toBeDisabled();

    // A failed save of the agreement leaves the signer ready to try again,
    // and nothing is signed without it.
    await signerPage.route(
      "**/api/signing/*/consent",
      (route) => route.abort(),
      { times: 1 },
    );
    await finishOrdinarySigning(signerPage);
    await expect(finish.getByRole("alert")).toHaveText(
      "Your agreement could not be saved right now.",
    );
    await expect(signerPage).not.toHaveURL(/\/done/);

    await finishButton.click();
    await expect(signerPage).toHaveURL(/\/sign\/[^/]+\/done/);
    await signerContext.close();
  });

  await test.step("the envelope records the agreement once", async () => {
    // Durable signing returns after enqueueing finalization. The fixture does
    // not run a background scheduler, so drain it before checking the result.
    if (e2eRecoveryEnabled) await drainRecovery();

    await page.goto(envelopeUrl);
    await expect(page.getByText("Completed", { exact: true })).toBeVisible();
    await expect(
      page.getByText(/agreed to use electronic records and signatures/),
    ).toHaveCount(1);
  });
});
