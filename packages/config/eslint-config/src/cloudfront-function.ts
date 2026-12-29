import type { Linter } from "eslint";

import { NO_INLINE_CONFIG } from "./no-inline-config.ts";

// The cloudfront-js-2.0 runtime, from CloudFront's list of what it supports. esbuild rewrites
// syntax the runtime lacks, but not built-ins: Node has these, so the tests pass, and the function
// fails only in CloudFront.
const RUNTIME = "The cloudfront-js-2.0 runtime doesn't have this.";

const MISSING_GLOBALS = [
  "AbortController",
  "Intl",
  "Map",
  "Proxy",
  "Reflect",
  "Set",
  "URL",
  "URLSearchParams",
  "WeakMap",
  "WeakSet",
  "clearInterval",
  "clearTimeout",
  "fetch",
  "process",
  "queueMicrotask",
  "require",
  "setImmediate",
  "setInterval",
  "setTimeout",
  "structuredClone",
];

const MISSING_PROPERTIES = [
  { object: "Array", property: "from" },
  { object: "Object", property: "fromEntries" },
  { object: "Object", property: "hasOwn" },
  { property: "at" },
  { property: "flat" },
  { property: "flatMap" },
];

// The rules for code that runs in the CloudFront Functions runtime. It may import its own modules,
// the runtime's `cloudfront` and `crypto`, and the packages named in `allowedImports`, which are
// bundled into it.
export function cloudfrontFunction(
  allowedImports: readonly string[],
): Linter.Config {
  const allowed = [
    String.raw`\.{1,2}/`,
    "cloudfront$",
    "crypto$",
    // A package by its name, or any module of it.
    ...allowedImports.map((name) => `${RegExp.escape(name)}(/|$)`),
  ];
  return {
    linterOptions: NO_INLINE_CONFIG,
    rules: {
      // What the base preset asks for in place of what the runtime has.
      "@typescript-eslint/prefer-for-of": "off",
      "unicorn/prefer-at": "off",
      "unicorn/prefer-node-protocol": "off",
      "unicorn/prefer-set-has": "off",
      "no-eval": "error",
      "no-new-func": "error",
      "no-console": ["error", { allow: ["log"] }],
      "no-restricted-globals": [
        "error",
        ...MISSING_GLOBALS.map((name) => ({ name, message: RUNTIME })),
      ],
      "no-restricted-properties": [
        "error",
        ...MISSING_PROPERTIES.map((rule) => ({ ...rule, message: RUNTIME })),
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "ForOfStatement",
          message: `${RUNTIME} Nor can esbuild rewrite it: use an index loop or an array method such as forEach.`,
        },
        {
          selector:
            "CallExpression[callee.object.name='console'][arguments.length>1]",
          message: "The runtime's console.log takes one argument. Concatenate.",
        },
      ],
      // The runtime provides cloudfront and crypto, and nothing else. Anything bundled counts
      // against 10 KB.
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: `^(?!${allowed.join("|")})`,
              message: `Code for the CloudFront Functions runtime may import only its own modules, the runtime's cloudfront and crypto, and ${allowedImports.length === 0 ? "nothing else" : allowedImports.join(", ")}.`,
            },
          ],
        },
      ],
    },
  };
}
