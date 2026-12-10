import { randomUUID } from "node:crypto";

import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
} from "@playwright/test";
import { hashPassword } from "better-auth/crypto";
import pg from "pg";

import { e2eAppUrl, e2eDatabaseUrl } from "../playwright.config";
import { startSignInWindowAfresh } from "./support/sign-in-limit";

async function signIn(
  database: pg.Client,
  request: APIRequestContext,
  id: string,
) {
  const email = `${id}@example.test`;
  const password = randomUUID();
  await database.query(
    'insert into public."user" (id, name, email, "emailVerified") values ($1, $2, $3, true)',
    [id, "Organization fixture", email],
  );
  await database.query(
    `insert into account (id, "accountId", "providerId", "userId", password)
     values ($1, $2, 'credential', $2, $3)`,
    [randomUUID(), id, await hashPassword(password)],
  );

  const login = await request.post("/api/auth/sign-in/email", {
    data: { email, password },
    headers: { origin: e2eAppUrl },
  });
  expect(login.status(), await login.text()).toBe(200);
}

async function createLabel(
  dialog: Locator,
  kind: "folder" | "tag",
  name: string,
) {
  await dialog
    .getByRole("button", { name: `New ${kind}`, exact: true })
    .click();
  await dialog.getByRole("textbox", { name: `Name`, exact: true }).fill(name);
  await dialog
    .getByRole("button", { name: `Create ${kind}`, exact: true })
    .click();
}

test("teammates can independently organize the same envelope without changing it", async ({
  browser,
  page,
  request,
}) => {
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });
  const [senderId, teammateId, teamId, draftId] = Array.from(
    { length: 4 },
    () => randomUUID(),
  );
  // The envelope ID column also supports existing non-UUID IDs.
  const sentId = `legacy-${randomUUID()}`;
  const otherContext = await browser.newContext();
  const teammate = await otherContext.newPage();
  const endpoint = "/api/envelope-organization";
  const sharedTitle = "Shared lease";
  const privateTitle = "Private lease draft";
  const now = Math.floor(Date.now() / 1000);

  await database.connect();
  try {
    await startSignInWindowAfresh(database);
    await signIn(database, page.request, senderId);
    await signIn(database, teammate.request, teammateId);
    await database.query(
      "insert into teams (id, name, created_at, updated_at) values ($1, $2, $3, $3)",
      [teamId, `Organization ${teamId}`, now],
    );
    await database.query(
      "insert into team_members (team_id, user_id, added_at) values ($1, $2, $4), ($1, $3, $4)",
      [teamId, senderId, teammateId, now],
    );
    await database.query(
      `insert into envelopes (id, user_id, title, status, source_pdf_key, source_pdf_filename,
         source_pdf_size_bytes, page_count, source_pdf_hash, sent_at, expires_at, created_at, updated_at)
       values ($1, $3, $4, 'sent', $1 || '.pdf', 'lease.pdf', 4, 1, repeat('a', 64), $6, $7, $6, $6),
              ($2, $3, $5, 'draft', $2 || '.pdf', 'lease.pdf', 4, 1, repeat('a', 64), null, null, $6, $6)`,
      [sentId, draftId, senderId, sharedTitle, privateTitle, now, now + 86_400],
    );

    const anonymous = await request.post(endpoint, {
      data: { kind: "folder", name: "Unauthorized" },
    });
    expect(anonymous.status()).toBe(401);

    await page.goto("/dashboard?view=team");
    const senderCard = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name: sharedTitle }) });
    const organize = senderCard.getByRole("button", { name: "Organize" });
    await organize.click();
    const dialog = page.getByRole("dialog", { name: "Organize envelope" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("combobox", { name: "Folder", exact: true }),
    ).toHaveValue("");

    // Hold the label creation refresh so the reopened dialog needs both the
    // saved assignment and the new choices before fresh server props arrive.
    const matchesRefresh = (url: URL) =>
      url.pathname === "/dashboard" && url.searchParams.has("_rsc");
    const delayedRefresh = Promise.withResolvers<void>();
    await page.route(matchesRefresh, async (route) => {
      await delayedRefresh.promise;
      await route.continue();
    });

    let folderId: string;
    try {
      const refreshRequested = page.waitForRequest(
        (request) =>
          matchesRefresh(new URL(request.url())) &&
          request.headers().rsc === "1",
      );
      await createLabel(dialog, "folder", "My contracts");
      await refreshRequested;
      const folderOption = dialog.getByRole("option", { name: "My contracts" });
      await expect(folderOption).toHaveCount(1);
      folderId = (await folderOption.getAttribute("value"))!;
      await createLabel(dialog, "tag", "Renewal");
      await expect(
        dialog.getByRole("checkbox", { name: "Renewal" }),
      ).toBeVisible();
      await createLabel(dialog, "tag", "Priority");
      await dialog
        .getByRole("combobox", { name: "Folder", exact: true })
        .selectOption(folderId);
      await dialog.getByRole("checkbox", { name: "Renewal" }).check();
      await dialog.getByRole("checkbox", { name: "Priority" }).check();
      await dialog.getByRole("button", { name: "Save organization" }).click();
      await expect(dialog).not.toBeVisible();
      await expect(organize).toBeFocused();
      await organize.click();
      await expect(
        dialog.getByRole("combobox", { name: "Folder", exact: true }),
      ).toHaveValue(folderId);
      await expect(
        dialog.getByRole("checkbox", { name: "Renewal" }),
      ).toBeChecked();
      await expect(
        dialog.getByRole("checkbox", { name: "Priority" }),
      ).toBeChecked();
      await dialog.getByRole("button", { name: "Save organization" }).click();
      await expect(dialog).not.toBeVisible();
    } finally {
      delayedRefresh.resolve();
    }

    await expect(senderCard).toContainText("My contracts");
    await expect(senderCard).toContainText("Renewal");
    await expect(senderCard).toContainText("Priority");

    const folderFilter = page.getByRole("combobox", {
      name: "Folder",
      exact: true,
    });
    await folderFilter.selectOption({ label: "My contracts" });
    await page.waitForURL(new RegExp(`[?&]folder=${folderId}(?:&|$)`), {
      waitUntil: "load",
    });
    await page
      .getByRole("combobox", { name: "Tag", exact: true })
      .selectOption({ label: "Renewal" });
    await page.waitForURL(/[?&]tag=[^&]+/, { waitUntil: "load" });
    const search = page.getByRole("searchbox");
    await search.fill("lease");
    await search.press("Enter");
    await expect(page).toHaveURL(/[?&]q=lease(?:&|$)/);
    await page.getByRole("button", { name: "Sent", exact: true }).click();
    await expect(page).toHaveURL(/[?&]filter=sent(?:&|$)/);
    const selected = new URL(page.url()).searchParams;
    expect(selected.get("folder")).toBe(folderId);
    expect(selected.get("tag")).toBeTruthy();
    expect(selected.get("q")).toBe("lease");
    expect(selected.get("view")).toBe("team");
    await expect(senderCard).toBeVisible();
    await expect(page.getByRole("heading", { name: privateTitle })).toHaveCount(
      0,
    );

    const crossViewerRename = await teammate.request.patch(
      `${endpoint}/folder/${folderId}`,
      { data: { name: "Renamed by teammate" } },
    );
    expect(crossViewerRename.status()).toBe(404);
    const crossViewerAssign = await teammate.request.patch(
      `/api/envelopes/${sentId}/organization`,
      { data: { folderId, tagIds: [] } },
    );
    expect(crossViewerAssign.status()).toBe(404);
    const hiddenDraft = await teammate.request.patch(
      `/api/envelopes/${draftId}/organization`,
      { data: { folderId: null, tagIds: [] } },
    );
    expect(hiddenDraft.status()).toBe(404);
    const wrongKind = await page.request.delete(
      `${endpoint}/organization/${folderId}`,
    );
    expect(wrongKind.status()).toBe(400);

    await teammate.goto("/dashboard?view=team");
    const teammateCard = teammate
      .getByRole("listitem")
      .filter({ has: teammate.getByRole("heading", { name: sharedTitle }) });
    await expect(teammateCard).toBeVisible();
    await expect(teammateCard).not.toContainText(
      /My contracts|Renewal|Priority/,
    );
    await expect(
      teammate.getByRole("option", { name: "My contracts" }),
    ).toHaveCount(0);
    await teammateCard.getByRole("button", { name: "Organize" }).click();
    const teammateDialog = teammate.getByRole("dialog", {
      name: "Organize envelope",
    });
    await createLabel(teammateDialog, "folder", "Team follow-up");
    await teammateDialog
      .getByRole("combobox", { name: "Folder", exact: true })
      .selectOption({ label: "Team follow-up" });
    await teammateDialog
      .getByRole("button", { name: "Save organization" })
      .click();
    await expect(teammateCard).toContainText("Team follow-up");
    await expect(senderCard).not.toContainText("Team follow-up");

    await organize.click();
    await dialog.getByText("Folders", { exact: true }).click();
    await dialog.getByRole("button", { name: "Rename My contracts" }).click();
    await dialog
      .getByRole("textbox", { name: "Name", exact: true })
      .fill("Filed leases");
    await dialog
      .getByRole("button", { name: "Rename folder", exact: true })
      .click();
    await expect(
      dialog.getByRole("button", { name: "Delete Filed leases" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Delete Filed leases" }).click();
    await dialog
      .getByRole("button", { name: "Delete folder", exact: true })
      .click();
    await expect(
      dialog.getByRole("option", { name: "Filed leases" }),
    ).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect
      .poll(() => Object.fromEntries(new URL(page.url()).searchParams))
      .toEqual({
        view: "team",
        q: "lease",
        filter: "sent",
        tag: selected.get("tag"),
      });
    await expect(senderCard).toBeVisible();

    // Seed a second page of matching results, with the shared lease on page 1.
    await database.query(
      `with older as (
         insert into envelopes (id, user_id, title, status, source_pdf_key, source_pdf_filename,
           source_pdf_size_bytes, page_count, source_pdf_hash, sent_at, expires_at, created_at, updated_at)
         select $3::text || '-page-' || n, $1, 'Older lease ' || n, 'sent', $3 || '-page-' || n || '.pdf',
           'lease.pdf', 4, 1, repeat('a', 64), $2::bigint - n, $2 + 86400, $2 - n, $2 - n
         from generate_series(1, 48) as n
         returning id
       )
       insert into personal_envelope_tag_assignments (user_id, envelope_id, tag_id)
       select $1, id, $4 from older`,
      [senderId, now, sentId, selected.get("tag")],
    );

    await folderFilter.selectOption("unfiled");
    await expect(page).toHaveURL(/[?&]folder=unfiled(?:&|$)/);
    await page.getByRole("link", { name: "Older", exact: true }).click();
    await expect(page).toHaveURL(/[?&]page=2(?:&|$)/);
    await expect(senderCard).toHaveCount(0);
    await page.getByRole("button", { name: "Manage folders and tags" }).click();
    const management = page.getByRole("dialog", {
      name: "Manage folders and tags",
    });
    await management.getByRole("button", { name: "Delete Renewal" }).click();
    await management
      .getByRole("button", { name: "Delete tag", exact: true })
      .click();
    await expect(
      management.getByRole("button", { name: "Delete Renewal" }),
    ).toHaveCount(0);
    await management
      .getByRole("button", { name: "Close", exact: true })
      .click();

    await expect(management).not.toBeVisible();
    await expect
      .poll(() => Object.fromEntries(new URL(page.url()).searchParams))
      .toEqual({ view: "team", q: "lease", filter: "sent", folder: "unfiled" });
    await expect(senderCard).toBeVisible();
    await expect(senderCard).not.toContainText(
      /Filed leases|Renewal|Team follow-up/,
    );
    await expect(senderCard).toContainText("Priority");
    await teammate.reload();
    await expect(teammateCard).toContainText("Team follow-up");
    const unchanged = await database.query(
      "select title, status, updated_at from envelopes where id = $1",
      [sentId],
    );
    expect(unchanged.rows).toEqual([
      { title: sharedTitle, status: "sent", updated_at: String(now) },
    ]);
  } finally {
    await otherContext.close();
    await database.query("delete from teams where id = $1", [teamId]);
    await database.query('delete from public."user" where id = any($1)', [
      [senderId, teammateId],
    ]);
    await database.end();
  }
});

test("saving organization returns focus to the dashboard when the opener disappears", async ({
  page,
}) => {
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const folderId = randomUUID();
  const title = "Unfiled lease";
  const now = Math.floor(Date.now() / 1000);

  await database.connect();
  try {
    await startSignInWindowAfresh(database);
    await signIn(database, page.request, userId);
    await database.query(
      `insert into envelopes (id, user_id, title, status, source_pdf_key, source_pdf_filename,
         source_pdf_size_bytes, page_count, source_pdf_hash, created_at, updated_at)
       values ($1, $2, $3, 'draft', $1 || '.pdf', 'lease.pdf', 4, 1, repeat('a', 64), $4, $4)`,
      [envelopeId, userId, title, now],
    );
    await database.query(
      "insert into personal_envelope_folders (user_id, id, name) values ($1, $2, 'Contracts')",
      [userId, folderId],
    );

    await page.goto("/dashboard?folder=unfiled");
    const card = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name: title }) });
    await card.getByRole("button", { name: "Organize" }).click();
    const dialog = page.getByRole("dialog", { name: "Organize envelope" });
    await dialog
      .getByRole("combobox", { name: "Folder", exact: true })
      .selectOption(folderId);
    await dialog.getByRole("button", { name: "Save organization" }).click();

    await expect(dialog).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Manage folders and tags" }),
    ).toBeFocused();
  } finally {
    await database.query('delete from public."user" where id = $1', [userId]);
    await database.end();
  }
});

test("deleting assigned labels prunes them before the dashboard refresh arrives", async ({
  page,
}) => {
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });
  const userId = randomUUID();
  const envelopeId = randomUUID();
  const folderId = randomUUID();
  const tagId = randomUUID();
  const title = "Tagged lease";
  const now = Math.floor(Date.now() / 1000);
  const delayedRefresh = Promise.withResolvers<void>();
  const matchesRefresh = (url: URL) =>
    url.pathname === "/dashboard" && url.searchParams.has("_rsc");

  await database.connect();
  try {
    await startSignInWindowAfresh(database);
    await signIn(database, page.request, userId);
    await database.query(
      `insert into envelopes (id, user_id, title, status, source_pdf_key, source_pdf_filename,
         source_pdf_size_bytes, page_count, source_pdf_hash, created_at, updated_at)
       values ($1, $2, $3, 'draft', $1 || '.pdf', 'lease.pdf', 4, 1, repeat('a', 64), $4, $4)`,
      [envelopeId, userId, title, now],
    );
    await database.query(
      "insert into personal_envelope_folders (user_id, id, name) values ($1, $2, 'Contracts')",
      [userId, folderId],
    );
    await database.query(
      "insert into personal_envelope_tags (user_id, id, name) values ($1, $2, 'Renewal')",
      [userId, tagId],
    );
    await database.query(
      "insert into personal_envelope_folder_assignments (user_id, envelope_id, folder_id) values ($1, $2, $3)",
      [userId, envelopeId, folderId],
    );
    await database.query(
      "insert into personal_envelope_tag_assignments (user_id, envelope_id, tag_id) values ($1, $2, $3)",
      [userId, envelopeId, tagId],
    );

    await page.goto("/dashboard");
    const card = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name: title }) });
    await expect(card).toContainText("Renewal");
    await page.getByRole("button", { name: "Manage folders and tags" }).click();
    const management = page.getByRole("dialog", {
      name: "Manage folders and tags",
    });
    await page.route(matchesRefresh, async (route) => {
      await delayedRefresh.promise;
      await route.continue();
    });

    try {
      const refreshRequested = page.waitForRequest(
        (request) =>
          matchesRefresh(new URL(request.url())) &&
          request.headers().rsc === "1",
      );
      await management.getByRole("button", { name: "Delete Renewal" }).click();
      await management
        .getByRole("button", { name: "Delete tag", exact: true })
        .click();
      await refreshRequested;
      await expect(
        management.getByRole("button", { name: "Delete Renewal" }),
      ).toHaveCount(0);

      await management
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(management).not.toBeVisible();
      await card.getByRole("button", { name: "Organize" }).click();
      const dialog = page.getByRole("dialog", { name: "Organize envelope" });
      const saveResponse = page.waitForResponse(
        (response) =>
          response
            .url()
            .endsWith(`/api/envelopes/${envelopeId}/organization`) &&
          response.request().method() === "PATCH",
      );
      await dialog.getByRole("button", { name: "Save organization" }).click();
      expect((await saveResponse).ok()).toBe(true);
      await expect(dialog).not.toBeVisible();

      await page
        .getByRole("button", { name: "Manage folders and tags" })
        .click();
      await management
        .getByRole("button", { name: "Delete Contracts" })
        .click();
      await management
        .getByRole("button", { name: "Delete folder", exact: true })
        .click();
      await expect(
        management.getByRole("button", { name: "Delete Contracts" }),
      ).toHaveCount(0);
      await management
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(management).not.toBeVisible();

      await card.getByRole("button", { name: "Organize" }).click();
      const folderDialog = page.getByRole("dialog", {
        name: "Organize envelope",
      });
      const folderSaveResponse = page.waitForResponse(
        (response) =>
          response
            .url()
            .endsWith(`/api/envelopes/${envelopeId}/organization`) &&
          response.request().method() === "PATCH",
      );
      await folderDialog
        .getByRole("button", { name: "Save organization" })
        .click();
      expect((await folderSaveResponse).ok()).toBe(true);
      await expect(folderDialog).not.toBeVisible();
    } finally {
      delayedRefresh.resolve();
    }
  } finally {
    await database.query('delete from public."user" where id = $1', [userId]);
    await database.end();
  }
});

test("the organization API rejects an envelope ID containing a NUL", async ({
  page,
}) => {
  const database = new pg.Client({ connectionString: e2eDatabaseUrl });
  const userId = randomUUID();

  await database.connect();
  try {
    await startSignInWindowAfresh(database);
    await signIn(database, page.request, userId);

    const response = await page.request.patch(
      "/api/envelopes/legacy%00id/organization",
      {
        data: { folderId: null, tagIds: [] },
      },
    );
    expect(response.status()).toBe(400);
    expect(await response.json()).toEqual({
      error: "Choose a valid envelope.",
    });
  } finally {
    await database.query('delete from public."user" where id = $1', [userId]);
    await database.end();
  }
});
