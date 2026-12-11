// Where the packages this repository publishes come from, and how each kind is versioned.

export interface Source {
  /** What the packages are listed under when choosing a release. */
  readonly group: string;
  /** Workspace package directories, from the workspace root, as globs. */
  readonly directories: readonly string[];
  /** The package script that builds the package, run in each directory. */
  readonly script: string;
  /** The built package, from each directory: what is packed and published. */
  readonly output: string;
  /**
   * `declared`: the directory's own manifest holds the version, which a release raises by the bump
   * a person chooses, or a person sets ahead by hand.
   * `derived`: the build writes the major and minor, at patch 0, and a release sets the patch.
   */
  readonly versioning: "declared" | "derived";
  /**
   * When a release's final is published. `merge`: as the release merges, and the package is never
   * published otherwise. `production`: once platform-prod has deployed the release, so a gateway's
   * package never offers a schema the pipeline has not deployed in full. Until then, a candidate
   * stands in for it, published as the release merges.
   */
  readonly finalAt: "merge" | "production";
}

export const SOURCES: readonly Source[] = [
  {
    group: "Gateway client",
    directories: ["gateways/shared/client"],
    script: "build",
    output: "dist",
    versioning: "declared",
    finalAt: "merge",
  },
  {
    group: "Domain SDK",
    directories: ["domains/sdk"],
    script: "build",
    output: "dist",
    versioning: "declared",
    finalAt: "merge",
  },
  {
    group: "Gateways",
    directories: ["gateways/services/*"],
    script: "codegen",
    output: ".gen/client/package",
    versioning: "derived",
    finalAt: "production",
  },
];
