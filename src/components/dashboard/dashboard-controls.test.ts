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
    if (specifier === "next/link") specifier = "next/link.js";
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
