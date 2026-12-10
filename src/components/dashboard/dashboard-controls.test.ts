import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// Node's test runner strips TypeScript but needs JSX compilation for the real UI.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      specifier = new URL(`../../${specifier.slice(2)}`, import.meta.url).href;
    }
    if (specifier.startsWith("file:") || specifier.startsWith(".")) {
      const url = new URL(specifier, context.parentURL);
      if (!existsSync(url) && !url.pathname.endsWith(".js")) {
        for (const extension of [".ts", ".tsx"]) {
          const path = `${fileURLToPath(url)}${extension}`;
          if (existsSync(path))
            return nextResolve(pathToFileURL(path).href, context);
        }
      }
    }
    if (specifier === "next/link" || specifier === "next/navigation")
      specifier += ".js";
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx")) {
      return {
        format: "module",
        shortCircuit: true,
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
          },
        }).outputText,
      };
    }
    return nextLoad(url, context);
  },
});

const { DashboardDocumentsPanel } =
  await import("./dashboard-documents-surface.tsx");
const { DashboardShell } = await import("./dashboard-shell.tsx");

test("dashboard search submits its selected archive filter and scope without a page", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardDocumentsPanel, {
      envelopes: [],
      filteredEnvelopes: [],
      selectedFilter: "All",
      filter: "scheduled-deletion",
      searchValue: "lease",
      onSearchChange: () => {},
      view: "team",
    }),
  );
  assert.match(html, /<form[^>]*method="get"[^>]*>/);
  assert.match(html, /<input[^>]*name="filter"[^>]*value="scheduled-deletion"/);
  assert.match(html, /<input[^>]*name="view"[^>]*value="team"/);
  assert.doesNotMatch(html, /name="page"/);
  assert.match(
    html,
    /<button[^>]*aria-pressed="true"[^>]*>Scheduled for deletion<\/button>/,
  );
  assert.match(html, /No documents match your search/);
});

test("Everyone search omits the default All filter from the submitted fields", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardDocumentsPanel, {
      envelopes: [],
      filter: "all",
      searchValue: "member@example.com",
      onSearchChange: () => {},
      view: "all",
    }),
  );
  assert.match(html, /<form[^>]*method="get"[^>]*>/);
  assert.match(html, /<input[^>]*name="view"[^>]*value="all"/);
  assert.match(html, /<input[^>]*name="q"[^>]*value="member@example.com"/);
  assert.doesNotMatch(html, /<input[^>]*name="filter"/);
});

test("archive-only dashboard exposes archive filters without the first-run upload prompt", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      envelopes: [],
      filter: "all",
      initialState: "archive-empty",
    }),
  );
  assert.match(html, /No active envelopes/);
  assert.match(html, /Voided/);
  assert.match(html, /Scheduled for deletion/);
  assert.doesNotMatch(html, /Upload a PDF and send it for signatures/);
  assert.doesNotMatch(html, /No documents yet/);
});

test("dashboard renders the server page without applying another status or search filter", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      filter: "scheduled-deletion",
      initialSearch: "found by server",
      envelopes: [
        {
          id: "scheduled-completed",
          title: "Stored agreement",
          status: "completed",
          statusLabel: "Completed",
          contextLine: "Scheduled for deletion",
          createdAtLabel: "Dec 9, 2026",
          organization: { folder: null, tags: [] },
          searchableEmails: [],
        },
      ],
    }),
  );
  assert.match(html, /Stored agreement/);
  assert.match(html, /aria-pressed="true"[^>]*>Scheduled for deletion/);
});

test("an empty status bucket offers reset filters instead of a first-run state", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      envelopes: [],
      filter: "voided",
      initialState: "default",
    }),
  );
  assert.match(html, /No documents match your search/);
  assert.match(html, /Reset filters/);
  assert.doesNotMatch(html, /No documents yet/);
});

const viewerFolder = {
  id: "f781f697-d970-44f8-9a85-aed4f368df73",
  name: "Contracts",
};
const viewerTag = {
  id: "537ef461-918e-4b93-9f89-004813b3497e",
  name: "Urgent",
};
const otherTag = {
  id: "751d5e4b-8c93-46ed-8891-412140433bd7",
  name: "Follow up",
};

test("folder and tag filters offer only the choices available to the viewer", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      filter: "all",
      folders: [viewerFolder],
      tags: [viewerTag, otherTag],
    }),
  );
  assert.match(
    html,
    /Folder<select[^>]*>.*<option value=""[^>]*>All folders<\/option>.*<option value="unfiled">Unfiled<\/option>.*>Contracts<\/option><\/select>/,
  );
  assert.match(
    html,
    /Tag<select[^>]*>.*<option value=""[^>]*>All tags<\/option>.*>Urgent<\/option>.*>Follow up<\/option><\/select>/,
  );
});

test("search retains filters and switching dashboard scope resets them", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      filter: "scheduled-deletion",
      initialSearch: "signed lease",
      folderId: viewerFolder.id,
      tagId: viewerTag.id,
      view: "team",
      views: ["mine", "team"],
      folders: [viewerFolder],
      tags: [viewerTag],
    }),
  );
  assert.match(html, /<input[^>]*name="filter"[^>]*value="scheduled-deletion"/);
  assert.match(
    html,
    new RegExp(`<input[^>]*name="folder"[^>]*value="${viewerFolder.id}"`),
  );
  assert.match(
    html,
    new RegExp(`<input[^>]*name="tag"[^>]*value="${viewerTag.id}"`),
  );
  assert.match(html, /<input[^>]*name="q"[^>]*value="signed lease"/);
  assert.match(html, /href="\/dashboard">Mine<\/a>/);
  assert.match(html, /href="\/dashboard\?view=team">My team<\/a>/);
});

test("an envelope card displays its assigned private labels and offers an Organize action", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      filter: "all",
      folders: [viewerFolder],
      tags: [viewerTag, otherTag],
      envelopes: [
        {
          id: "filed",
          title: "Stored agreement",
          status: "sent",
          statusLabel: "Sent",
          contextLine: "Out for signature",
          createdAtLabel: "Dec 10, 2026",
          organization: { folder: viewerFolder, tags: [viewerTag] },
          searchableEmails: [],
        },
      ],
    }),
  );
  const card = html.match(/<li[^>]*>.*?<\/li>/)?.[0];
  assert.ok(card);
  assert.match(card, />Contracts<\/span>/);
  assert.match(card, />Urgent<\/span>/);
  assert.doesNotMatch(card, /Follow up/);
  assert.match(
    card,
    /<button[^>]*aria-haspopup="dialog"[^>]*>Organize<\/button>/,
  );
});

test("users with no envelopes can manage retained labels from the empty dashboard", () => {
  const html = renderToStaticMarkup(
    createElement(DashboardShell, {
      filter: "all",
      folders: [viewerFolder],
      initialState: "empty",
    }),
  );
  assert.match(html, /No documents yet/);
  assert.match(
    html,
    /<button[^>]*aria-haspopup="dialog"[^>]*>Manage folders and tags<\/button>/,
  );
});
