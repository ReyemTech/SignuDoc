// The software bill of materials (SBOM) attached to each release: every npm
// package a production install contains (`npm ci --omit=dev`), in CycloneDX
// format. scripts/release-sbom.ts writes it.
//
// It is not made with `npm sbom --omit=dev`, which leaves out a production
// package as soon as a development package also depends on it, and then
// what that package brings in. For v0.9.5 that left out zod, which the app
// depends on directly, and pg's protocol and type parsers, which
// @types/pg also depends on.
//
// Instead the full `npm sbom` (every installed package) is cut down to the
// packages the lockfile does not mark as development-only. That is the rule
// npm itself installs by with --omit=dev, so the SBOM lists what such an
// install puts on disk. It includes a few packages that are optional for
// the app and also wanted by development tools, such as sharp, which
// next/image uses where it is installed.

type LockfileEntry = {
  dev?: boolean;
  name?: string;
  version?: string;
};

export type Lockfile = { packages: Record<string, LockfileEntry> };

type Component = { "bom-ref": string; name: string; version: string };

type Dependency = { dependsOn?: string[]; ref: string };

export type CycloneDxBom = {
  components: Component[];
  dependencies?: Dependency[];
  metadata: { component: { "bom-ref": string } };
};

const NODE_MODULES = "node_modules/";

/** Every package, as name@version, that the lockfile does not mark dev. */
export function productionPackages(lockfile: Lockfile): Set<string> {
  const packages = new Set<string>();

  for (const [location, entry] of Object.entries(lockfile.packages)) {
    // "" is the project itself; a link has no version of its own.
    if (!location || entry.dev || !entry.version) {
      continue;
    }

    const name =
      entry.name ??
      location.slice(location.lastIndexOf(NODE_MODULES) + NODE_MODULES.length);

    packages.add(`${name}@${entry.version}`);
  }

  return packages;
}

/**
 * The full `npm sbom` with only the production packages, and its
 * dependency graph trimmed to match.
 */
export function keepProductionPackages<Bom extends CycloneDxBom>(
  bom: Bom,
  lockfile: Lockfile,
): Bom {
  const production = productionPackages(lockfile);
  const components = bom.components.filter((component) =>
    production.has(`${component.name}@${component.version}`),
  );
  const kept = new Set([
    bom.metadata.component["bom-ref"],
    ...components.map((component) => component["bom-ref"]),
  ]);
  const dependencies = bom.dependencies
    ?.filter((dependency) => kept.has(dependency.ref))
    .map((dependency) => ({
      ...dependency,
      dependsOn: dependency.dependsOn?.filter((ref) => kept.has(ref)),
    }));

  return { ...bom, components, ...(dependencies ? { dependencies } : {}) };
}
