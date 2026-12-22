import path from "node:path";

import { expect, test, type Page, type TestInfo } from "@playwright/test";

import { signInAsAdministrator } from "./support/admin-session";
import { writeSamplePdf } from "./support/sample-pdf";

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator. The file name keeps it after that one: Playwright runs
// the files in alphabetical order.
//
// Set E2E_SCREENSHOT_DIR to also keep a picture of each step.

const TEMPLATE_NAME = "Consulting agreement";

async function keepScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const directory = process.env.E2E_SCREENSHOT_DIR;

  // From the top, so the sticky header is where it belongs in the picture.
  await page.evaluate(() => window.scrollTo(0, 0));

  const screenshot = await page.screenshot({
    // The page fades in; the picture is of where it ends up.
    animations: "disabled",
    fullPage: true,
    path: directory ? path.join(directory, `${name}.png`) : undefined,
  });

  await testInfo.attach(name, { body: screenshot, contentType: "image/png" });
}

function templateItem(page: Page) {
  return page.getByRole("listitem").filter({
    has: page.getByRole("heading", { exact: true, name: TEMPLATE_NAME }),
  });
}

async function placeSignatureFor(page: Page, roleName: string, y: number) {
  await page
    .getByRole("button", {
      name: new RegExp(`${roleName} \\d+ fields? placed`),
    })
    .click();
  await page.getByRole("button", { exact: true, name: "Signature" }).click();

  const placementTarget = page.getByLabel("Place Signature on page 1");
  const box = await placementTarget.boundingBox();

  await placementTarget.click({
    position: { x: box!.width * 0.3, y: box!.height * y },
  });
  await expect(page.getByRole("status")).toHaveText("Saved");
}

test("a sender sets up a template from a PDF, without an envelope, and uses it", async ({
  page,
}, testInfo) => {
  let templateId = "";

  await test.step("the upload starts a template", async () => {
    await signInAsAdministrator(page);
    await page.goto("/templates");
    await page.getByRole("link", { name: "New template" }).first().click();
    await expect(page).toHaveURL(/\/templates\/new$/);
    await expect(
      page.getByRole("heading", { name: "New template" }),
    ).toBeVisible();

    const pdfPath = await writeSamplePdf(
      testInfo.outputPath("consulting-agreement.pdf"),
    );

    await page.getByLabel("Upload PDF").setInputFiles(pdfPath);
    // Named after the file until the sender names it.
    await expect(page.getByLabel("Template name")).toHaveValue(
      "consulting agreement",
    );
    await page.getByLabel("Template name").fill(TEMPLATE_NAME);
    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/templates\/[^/]+\/roles$/);
    templateId = /\/templates\/([^/]+)\/roles$/.exec(page.url())?.[1] ?? "";
    expect(templateId).not.toBe("");
  });

  await test.step("the sender names who signs, by role, and in what order", async () => {
    await expect(page.getByLabel("Signer 1 role name")).toHaveValue("Signer 1");
    await page.getByLabel("Signer 1 role name").fill("Client");
    await page.getByRole("button", { name: "+ Add another signer" }).click();
    await page.getByLabel("Signer 2 role name").fill("Consultant");
    await page
      .getByRole("checkbox", { name: "Sign at the same time as Signer 1" })
      .check();
    await page.getByRole("button", { name: "+ Add another signer" }).click();
    await page
      .getByLabel("Signer 3 role", { exact: true })
      .selectOption("approver");
    await page.getByLabel("Signer 3 role name").fill("client");
    // Two roles of one name could not be told apart when it is used.
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Give each signer in the template a different" }),
    ).toHaveCount(2);
    await page.getByLabel("Signer 3 role name").fill("Manager");
    await keepScreenshot(page, testInfo, "new-template-roles");
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/templates\/[^/]+\/prepare$/);
  });

  await test.step("left half done, it is listed as not ready", async () => {
    // The approver has no fields, so only the two who sign are offered.
    await expect(
      page.getByRole("button", { name: /Manager \d+ fields? placed/ }),
    ).toHaveCount(0);
    await placeSignatureFor(page, "Client", 0.6);
    await expect(
      page.getByRole("button", { name: "Save template" }),
    ).toBeDisabled();

    await page.goto("/templates");

    const item = templateItem(page);

    await expect(item.getByText("Not ready")).toBeVisible();
    await expect(item).toContainText("Consultant is missing one.");
    await expect(item.getByText("1. Client")).toBeVisible();
    await expect(item.getByText("3. Manager")).toBeVisible();
    await expect(item.getByRole("link", { name: "Use template" })).toHaveCount(
      0,
    );
    await keepScreenshot(page, testInfo, "new-template-not-ready");
    await item.getByRole("link", { name: "Finish setting up" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/templates/${templateId}/prepare$`),
    );
  });

  await test.step("Back keeps the roles, and the template is finished", async () => {
    await page.getByRole("link", { name: "Back" }).click();
    await expect(page).toHaveURL(/\/roles$/);
    await expect(page.getByLabel("Signer 2 role name")).toHaveValue(
      "Consultant",
    );
    await expect(
      page.getByRole("checkbox", { name: "Sign at the same time as Signer 1" }),
    ).toBeChecked();
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);

    // The field placed before is still the client's.
    await expect(
      page.getByRole("button", { name: /Client 1 field placed/ }),
    ).toBeVisible();
    await placeSignatureFor(page, "Consultant", 0.75);
    await keepScreenshot(page, testInfo, "new-template-fields");
    await page.getByRole("button", { name: "Save template" }).click();
    await expect(page).toHaveURL(/\/templates$/);

    const item = templateItem(page);

    await expect(item.getByText("Not ready")).toHaveCount(0);
    await expect(item).toContainText("2 pages · 2 fields");
    await keepScreenshot(page, testInfo, "new-template-list");
  });

  await test.step("it is used like any other template", async () => {
    await templateItem(page)
      .getByRole("link", { name: "Use template" })
      .click();
    await expect(page).toHaveURL(new RegExp(`/templates/${templateId}/use$`));
    await page
      .getByLabel("Envelope title")
      .fill("Consulting agreement, Initech");
    await page.getByLabel("Client name").fill("Ines Initech");
    await page.getByLabel("Client email").fill("ines@example.com");
    await page.getByLabel("Consultant name").fill("Cody Consultant");
    await page.getByLabel("Consultant email").fill("cody@example.com");
    await page.getByLabel("Manager name").fill("Mina Manager");
    await page.getByLabel("Manager email").fill("mina@example.com");
    await page.getByRole("button", { name: "Create draft" }).click();

    // A draft with the template's fields on the people named, ready to
    // check and send.
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/review$/);
    await expect(
      page.getByRole("heading", { name: "Consulting agreement, Initech" }),
    ).toBeVisible();
    await expect(page.getByText("Ines Initech")).toBeVisible();
    await expect(page.getByText("Cody Consultant")).toBeVisible();
    await expect(page.getByText("(1 field)")).toHaveCount(2);
  });
});
