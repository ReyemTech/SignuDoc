import assert from "node:assert/strict";
import { test } from "node:test";

import { keepProductionPackages, productionPackages } from "./sbom.ts";

// A small project with the shapes that broke `npm sbom --omit=dev`: a
// production package (zod) that a development tool also depends on, and a
// production package (pg) whose parser (pg-types) a development package
// (@types/pg) also depends on.
const lockfile = {
  packages: {
    "": { name: "example", version: "1.0.0" },
    "node_modules/zod": { version: "4.6.7" },
    "node_modules/pg": { version: "8.23.1" },
    "node_modules/pg-types": { version: "2.2.0" },
    "node_modules/eslint-plugin-react-hooks": { dev: true, version: "7.0.1" },
    "node_modules/eslint-plugin-react-hooks/node_modules/zod": {
      dev: true,
      version: "3.25.76",
    },
    "node_modules/@types/pg": { dev: true, version: "8.15.6" },
    // Optional for the app, and also wanted by a development tool: npm
    // installs it with --omit=dev, so it counts.
    "node_modules/sharp": { devOptional: true, version: "0.35.5" },
    // Installed under another name (an npm: alias).
    "node_modules/pdf-parser": { name: "pdf-lib", version: "1.17.1" },
  },
};

const component = (name: string, version: string) => ({
  "bom-ref": `${name}@${version}`,
  name,
  version,
});

const fullBom = {
  bomFormat: "CycloneDX",
  components: [
    component("zod", "4.6.7"),
    component("pg", "8.23.1"),
    component("pg-types", "2.2.0"),
    component("eslint-plugin-react-hooks", "7.0.1"),
    component("zod", "3.25.76"),
    component("@types/pg", "8.15.6"),
    component("sharp", "0.35.5"),
    component("pdf-lib", "1.17.1"),
  ],
  dependencies: [
    {
      dependsOn: [
        "zod@4.6.7",
        "pg@8.23.1",
        "sharp@0.35.5",
        "pdf-lib@1.17.1",
        "eslint-plugin-react-hooks@7.0.1",
        "@types/pg@8.15.6",
      ],
      ref: "example@1.0.0",
    },
    { dependsOn: ["pg-types@2.2.0"], ref: "pg@8.23.1" },
    {
      dependsOn: ["zod@4.6.7", "zod@3.25.76"],
      ref: "eslint-plugin-react-hooks@7.0.1",
    },
    { dependsOn: ["pg-types@2.2.0"], ref: "@types/pg@8.15.6" },
    { dependsOn: [], ref: "zod@4.6.7" },
  ],
  metadata: { component: component("example", "1.0.0") },
};

test("the production packages are those the lockfile does not mark dev", () => {
  assert.deepEqual(
    [...productionPackages(lockfile)].sort(),
    [
      "pdf-lib@1.17.1",
      "pg-types@2.2.0",
      "pg@8.23.1",
      "sharp@0.35.5",
      "zod@4.6.7",
    ].sort(),
  );
});

test("a production package stays in the SBOM when a development one also depends on it", () => {
  const bom = keepProductionPackages(fullBom, lockfile);

  assert.deepEqual(
    bom.components.map((entry) => entry["bom-ref"]),
    [
      "zod@4.6.7",
      "pg@8.23.1",
      "pg-types@2.2.0",
      "sharp@0.35.5",
      "pdf-lib@1.17.1",
    ],
  );
  // The rest of the document is left as npm wrote it.
  assert.equal(bom.bomFormat, "CycloneDX");
  assert.deepEqual(bom.metadata, fullBom.metadata);
});

test("the dependency graph keeps only production packages", () => {
  const bom = keepProductionPackages(fullBom, lockfile);

  assert.deepEqual(bom.dependencies, [
    {
      dependsOn: ["zod@4.6.7", "pg@8.23.1", "sharp@0.35.5", "pdf-lib@1.17.1"],
      ref: "example@1.0.0",
    },
    { dependsOn: ["pg-types@2.2.0"], ref: "pg@8.23.1" },
    { dependsOn: [], ref: "zod@4.6.7" },
  ]);
});
