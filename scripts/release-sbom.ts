// Writes the release SBOM to standard output: the full `npm sbom`, cut down
// to the packages a production install contains. src/lib/sbom.ts says why it
// is not `npm sbom --omit=dev`. Run it after `npm ci`, in the project whose
// SBOM it is.
//
// Usage: node scripts/release-sbom.ts > signudoc-<version>.cdx.json

import { execFileSync } from "node:child_process";
import fs from "node:fs";

import {
  type CycloneDxBom,
  keepProductionPackages,
  type Lockfile,
} from "../src/lib/sbom.ts";

const fullBom = JSON.parse(
  execFileSync(
    "npm",
    ["sbom", "--sbom-format=cyclonedx", "--sbom-type=application"],
    // The full SBOM of a project this size runs to a few megabytes.
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  ),
) as CycloneDxBom;
const lockfile = JSON.parse(
  fs.readFileSync("package-lock.json", "utf8"),
) as Lockfile;

process.stdout.write(
  `${JSON.stringify(keepProductionPackages(fullBom, lockfile), null, 2)}\n`,
);
