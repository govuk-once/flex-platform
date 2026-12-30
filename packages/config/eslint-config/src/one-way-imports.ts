import path from "node:path";

import type { Rule } from "eslint";

import { findUpSync } from "./find-up.ts";

interface Options {
  /** What a workspace package's name may start with, after `@repo/`, as regular expressions. */
  readonly allowed: readonly string[];
  readonly message: string;
}

// Holds every way a module names another to the same rule: a static import or export, a type's
// `import("…")` and a dynamic import, which `no-restricted-imports` doesn't see. A relative path
// that leaves the package would reach another without naming it.
export const oneWayImports: Rule.RuleModule = {
  meta: {
    type: "problem",
    schema: [
      {
        type: "object",
        properties: {
          allowed: { type: "array", items: { type: "string" } },
          message: { type: "string" },
        },
        required: ["allowed", "message"],
        additionalProperties: false,
      },
    ],
    messages: {
      workspace: "{{message}}",
      outside:
        "This path leaves the package. Import another package by its name, if its boundary allows it.",
      unread: "Import a module by a literal name, so its boundary can be read.",
    },
  },
  create(context) {
    const { allowed, message } = context.options[0] as Options;
    const refused = new RegExp(
      `^(@repo/(?!${allowed.join("|")})|@govuk-once/)`,
    );
    const directory = path.dirname(path.resolve(context.filename));
    const root = path.dirname(findUpSync("package.json", directory));

    function check(node: Rule.Node, source: unknown): void {
      if (typeof source !== "string") {
        context.report({ node, messageId: "unread" });
      } else if (refused.test(source)) {
        context.report({ node, messageId: "workspace", data: { message } });
      } else if (/^\.{0,2}(\/|$)/.test(source)) {
        const target = path.relative(root, path.resolve(directory, source));
        if (target.split(path.sep)[0] === "..") {
          context.report({ node, messageId: "outside" });
        }
      }
    }

    // A type's `import("…")`, and `import x = require("…")`, are the TypeScript parser's own nodes.
    type Node = Rule.Node & {
      readonly source?: { readonly value?: unknown } | null;
      readonly expression?: { readonly value?: unknown };
    };
    const named = (node: Node) => {
      check(node, node.source?.value);
    };
    return {
      ImportDeclaration: named,
      ExportAllDeclaration: named,
      "ExportNamedDeclaration[source!=null]": named,
      ImportExpression: named,
      TSImportType: named,
      TSExternalModuleReference: (node: Node) => {
        check(node, node.expression?.value);
      },
    };
  },
};
