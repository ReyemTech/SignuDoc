import path from "node:path";

import {
  expect,
  test,
  type Browser,
  type Page,
  type TestInfo,
} from "@playwright/test";
import pg from "pg";

import { e2eDatabaseUrl } from "../playwright.config";
import { E2E_PASSWORD, signInAsAdministrator } from "./support/admin-session";
import { extractLink, waitForEmail } from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";
import { startSignInWindowAfresh } from "./support/sign-in-limit";

/** The text, matched literally inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Runs after signing-flow.spec.ts, which sets up the install and its
// administrator. The file name keeps it after that one: Playwright runs
// the files in alphabetical order.
//
// Set E2E_SCREENSHOT_DIR to also keep a picture of the Templates page as
// each of the three people sees it.

const SHARED_TEMPLATE = "Team consulting agreement";
const PRIVATE_TEMPLATE = "My private side letter";
const ROLE_NAME = "Client";

async function signUpAndLogIn(
  browser: Browser,
  input: { email: string; name: string },
): Promise<Page> {
  const context = await browser.newContext({
    viewport: { height: 900, width: 1440 },
  });
  const page = await context.newPage();

  await page.goto("/signup");
  await page.getByLabel("Full name").fill(input.name);
  await page.getByLabel("Email").fill(input.email);
  await page.getByLabel("Password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await expect(
    page.getByText("Check your email to verify your sender account."),
  ).toBeVisible();

  const verificationEmail = await waitForEmail({
    template: "email_verification",
    to: input.email,
  });

  await page.goto(
    extractLink(verificationEmail.text, "/api/auth/verify-email"),
  );
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Email").fill(input.email);
  await page.getByLabel("Password").fill(E2E_PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  return page;
}

async function saveAsTemplate(
  page: Page,
  envelopeId: string,
  input: { name: string; shared: boolean },
) {
  await page.goto(`/envelopes/${envelopeId}`);
  await page.getByRole("button", { name: "Save as template" }).click();

  const dialog = page.getByRole("dialog", { name: "Save as a template" });

  await dialog.getByLabel("Template name").fill(input.name);
  await dialog.getByRole("textbox", { name: /^Signer 1/ }).fill(ROLE_NAME);

  // The sender is on a team, so the dialog offers sharing, unticked.
  const share = dialog.getByRole("checkbox", { name: /^Share with my teams/ });

  await expect(share).not.toBeChecked();

  if (input.shared) {
    await share.check();
  }

  await dialog.getByRole("button", { name: "Save template" }).click();
  await expect(
    page.getByText(`Saved as the template “${input.name}”.`),
  ).toBeVisible();
}

function templateItem(page: Page, name: string) {
  return page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { exact: true, name }) });
}

async function keepScreenshot(page: Page, testInfo: TestInfo, name: string) {
  const directory = process.env.E2E_SCREENSHOT_DIR;
  const screenshot = await page.screenshot({
    // The page fades in; the picture is of where it ends up.
    animations: "disabled",
    fullPage: true,
    path: directory ? path.join(directory, `${name}.png`) : undefined,
  });

  await testInfo.attach(name, { body: screenshot, contentType: "image/png" });
}

test("a sender shares a template with their team, and only that one", async ({
  browser,
  page: adminPage,
}, testInfo) => {
  const runId = String(Date.now());
  const teamName = `Consulting ${runId}`;
  const author = {
    email: `alex.author+${runId}@example.com`,
    name: "Alex Author",
  };
  const teammate = {
    email: `blair.teammate+${runId}@example.com`,
    name: "Blair Teammate",
  };
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });

  await database.connect();

  try {
    await startSignInWindowAfresh(database);
  } finally {
    await database.end();
  }

  let authorPage!: Page;
  let teammatePage!: Page;

  await test.step("two senders make accounts", async () => {
    authorPage = await signUpAndLogIn(browser, author);
    teammatePage = await signUpAndLogIn(browser, teammate);
  });

  await test.step("the administrator puts both on one team", async () => {
    await signInAsAdministrator(adminPage);
    await adminPage.goto("/settings");
    await adminPage.getByLabel("Team name").fill(teamName);
    await adminPage.getByRole("button", { name: "Add team" }).click();

    const memberEmail = adminPage.getByLabel(
      `Email of someone to add to ${teamName}`,
    );
    const members = adminPage.getByRole("list", {
      name: `Members of ${teamName}`,
    });

    for (const person of [author, teammate]) {
      await memberEmail.fill(person.email);
      await memberEmail.press("Enter");
      await expect(members).toContainText(person.email);
    }
  });

  let envelopeId = "";

  await test.step("the author saves one template shared and one private", async () => {
    const pdfPath = await writeSamplePdf(
      testInfo.outputPath("team-template.pdf"),
    );

    await authorPage.goto("/envelopes/new");
    await authorPage
      .getByLabel("Envelope title")
      .fill("Consulting agreement, Acme");
    await authorPage.getByLabel("Upload PDF").setInputFiles(pdfPath);
    await authorPage.getByRole("button", { name: "Next ->" }).click();
    await expect(authorPage).toHaveURL(/\/envelopes\/[^/]+\/signers$/);
    envelopeId =
      /\/envelopes\/([^/]+)\/signers$/.exec(authorPage.url())?.[1] ?? "";
    expect(envelopeId).not.toBe("");

    await authorPage.getByLabel("Signer 1 name").fill("Casey Client");
    await authorPage
      .getByLabel("Signer 1 email")
      .fill(`casey.client+${runId}@example.com`);
    await authorPage.getByRole("button", { name: "Next →" }).click();
    await expect(authorPage).toHaveURL(/\/prepare$/);

    // A signature field, so a draft made from the template can be sent.
    await authorPage
      .getByRole("button", { exact: true, name: "Signature" })
      .click();

    const placementTarget = authorPage.getByLabel("Place Signature on page 1");
    const box = await placementTarget.boundingBox();

    await placementTarget.click({
      position: { x: box!.width * 0.3, y: box!.height * 0.6 },
    });
    await expect(authorPage.getByRole("status")).toHaveText("Saved");

    await saveAsTemplate(authorPage, envelopeId, {
      name: SHARED_TEMPLATE,
      shared: true,
    });
    await saveAsTemplate(authorPage, envelopeId, {
      name: PRIVATE_TEMPLATE,
      shared: false,
    });

    await authorPage.goto("/templates");

    const shared = templateItem(authorPage, SHARED_TEMPLATE);
    const privateItem = templateItem(authorPage, PRIVATE_TEMPLATE);

    await expect(shared.getByText("Shared with your teams")).toBeVisible();
    await expect(privateItem.getByText("Shared with your teams")).toHaveCount(
      0,
    );
    // Their own, so they may delete either and change the sharing.
    await expect(
      shared.getByRole("button", {
        name: `Stop sharing the template ${SHARED_TEMPLATE}`,
      }),
    ).toBeVisible();
    await expect(
      privateItem.getByRole("button", {
        name: `Share the template ${PRIVATE_TEMPLATE} with your teams`,
      }),
    ).toBeVisible();
    await expect(
      privateItem.getByRole("button", {
        name: `Delete the template ${PRIVATE_TEMPLATE}`,
      }),
    ).toBeVisible();
    // Nobody has shared one with them, so the page is not split.
    await expect(
      authorPage.getByRole("heading", { name: "From my teams" }),
    ).toHaveCount(0);
    await keepScreenshot(authorPage, testInfo, "templates-author");
  });

  let sharedTemplateId = "";

  await test.step("the teammate sees the shared one under From my teams and uses it", async () => {
    await teammatePage.goto("/templates");
    await expect(
      teammatePage.getByRole("heading", { name: "My templates" }),
    ).toBeVisible();
    await expect(
      teammatePage.getByText("You have not saved any templates yet."),
    ).toBeVisible();
    await expect(
      teammatePage.getByRole("heading", { name: "From my teams" }),
    ).toBeVisible();

    const shared = templateItem(teammatePage, SHARED_TEMPLATE);

    await expect(shared).toContainText(
      new RegExp(
        `Saved .+ by ${escapeRegExp(author.name)} \\(${escapeRegExp(author.email)}\\)`,
      ),
    );
    await expect(shared.getByText(`1. ${ROLE_NAME}`)).toBeVisible();
    await expect(
      teammatePage.getByRole("heading", { name: PRIVATE_TEMPLATE }),
    ).toHaveCount(0);
    // Someone else's: no Delete, no sharing switch.
    await expect(shared.getByRole("button", { name: /Delete/ })).toHaveCount(0);
    await expect(
      shared.getByRole("button", { name: /sharing|Share/ }),
    ).toHaveCount(0);
    await keepScreenshot(teammatePage, testInfo, "templates-teammate");

    const useLink = shared.getByRole("link", { name: "Use template" });

    sharedTemplateId =
      /\/templates\/([^/]+)\/use$/.exec(
        (await useLink.getAttribute("href")) ?? "",
      )?.[1] ?? "";
    expect(sharedTemplateId).not.toBe("");

    // Nor can they stop the sharing or delete it behind the page's back.
    const patch = await teammatePage.request.patch(
      `/api/templates/${sharedTemplateId}`,
      { data: { sharedWithTeams: false } },
    );

    expect(patch.ok()).toBe(false);

    const remove = await teammatePage.request.delete(
      `/api/templates/${sharedTemplateId}`,
    );

    expect(remove.ok()).toBe(false);

    await useLink.click();
    await expect(teammatePage).toHaveURL(/\/templates\/[^/]+\/use$/);
    await teammatePage
      .getByLabel("Envelope title")
      .fill("Consulting agreement, Globex");
    await teammatePage.getByLabel(`${ROLE_NAME} name`).fill("Gale Globex");
    await teammatePage
      .getByLabel(`${ROLE_NAME} email`)
      .fill(`gale.globex+${runId}@example.com`);
    await teammatePage.getByRole("button", { name: "Create draft" }).click();

    // The draft is the teammate's own, with the author's field in place.
    await expect(teammatePage).toHaveURL(/\/envelopes\/[^/]+\/review$/);
    expect(teammatePage.url()).not.toContain(envelopeId);
    await expect(
      teammatePage.getByRole("heading", {
        name: "Consulting agreement, Globex",
      }),
    ).toBeVisible();
    await expect(teammatePage.getByText("Gale Globex")).toBeVisible();
    await expect(teammatePage.getByText("(1 field)")).toBeVisible();
  });

  await test.step("the administrator sees the shared one but not the private one", async () => {
    await adminPage.goto("/templates");

    const shared = templateItem(adminPage, SHARED_TEMPLATE);

    await expect(shared).toContainText(`by ${author.name}`);
    await expect(
      shared.getByRole("button", {
        name: `Delete the template ${SHARED_TEMPLATE}`,
      }),
    ).toBeVisible();
    await expect(
      adminPage.getByRole("heading", { name: PRIVATE_TEMPLATE }),
    ).toHaveCount(0);
    await keepScreenshot(adminPage, testInfo, "templates-administrator");
  });

  await test.step("the author stops sharing, and it is gone for the others", async () => {
    await authorPage.goto("/templates");
    await templateItem(authorPage, SHARED_TEMPLATE)
      .getByRole("button", {
        name: `Stop sharing the template ${SHARED_TEMPLATE}`,
      })
      .click();
    await expect(
      templateItem(authorPage, SHARED_TEMPLATE).getByRole("button", {
        name: `Share the template ${SHARED_TEMPLATE} with your teams`,
      }),
    ).toBeVisible();
    await expect(
      templateItem(authorPage, SHARED_TEMPLATE).getByText(
        "Shared with your teams",
      ),
    ).toHaveCount(0);

    await teammatePage.goto("/templates");
    await expect(
      teammatePage.getByRole("heading", { name: SHARED_TEMPLATE }),
    ).toHaveCount(0);
    await expect(
      teammatePage.getByRole("heading", { name: "From my teams" }),
    ).toHaveCount(0);
    // Its page is closed to them too. The app streams its pages, so the
    // answer is the not-found page rather than a 404 status.
    await teammatePage.goto(`/templates/${sharedTemplateId}/use`);
    await expect(
      teammatePage.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(
      teammatePage.getByRole("button", { name: "Create draft" }),
    ).toHaveCount(0);

    await adminPage.goto("/templates");
    await expect(
      adminPage.getByRole("heading", { name: SHARED_TEMPLATE }),
    ).toHaveCount(0);
  });

  await test.step("shared again, the administrator deletes it", async () => {
    await authorPage.goto("/templates");
    await templateItem(authorPage, SHARED_TEMPLATE)
      .getByRole("button", {
        name: `Share the template ${SHARED_TEMPLATE} with your teams`,
      })
      .click();
    await expect(
      templateItem(authorPage, SHARED_TEMPLATE).getByText(
        "Shared with your teams",
      ),
    ).toBeVisible();

    await adminPage.goto("/templates");
    await templateItem(adminPage, SHARED_TEMPLATE)
      .getByRole("button", {
        name: `Delete the template ${SHARED_TEMPLATE}`,
      })
      .click();

    const confirmation = adminPage.getByRole("dialog", {
      name: "Delete this template?",
    });

    await expect(confirmation).toContainText(
      `${author.name} (${author.email}) saved it and shared it with their teams.`,
    );
    await confirmation.getByRole("button", { name: "Delete template" }).click();
    await expect(confirmation).toBeHidden();
    await expect(
      adminPage.getByRole("heading", { name: SHARED_TEMPLATE }),
    ).toHaveCount(0);

    // Gone for its author too; their private one is untouched.
    await authorPage.goto("/templates");
    await expect(
      authorPage.getByRole("heading", { name: SHARED_TEMPLATE }),
    ).toHaveCount(0);
    await expect(
      authorPage.getByRole("heading", { name: PRIVATE_TEMPLATE }),
    ).toBeVisible();
  });

  await authorPage.context().close();
  await teammatePage.context().close();
});
