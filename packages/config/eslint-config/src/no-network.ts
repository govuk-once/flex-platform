import { defineConfig } from "eslint/config";

// Bare and node:-prefixed specifiers resolve to the same builtin, so ban both spellings.
const NETWORK_BUILTINS = ["http", "https", "http2", "net", "dgram", "tls"];

// Third-party clients code might reach for instead. Not exhaustive; review transport
// dependencies separately.
const NETWORK_PACKAGES = ["undici"];

const NETWORK_GLOBALS = ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"];

// Refuses the ways code reaches the network itself. The message says what it uses instead.
export const noNetwork = (message: string) =>
  defineConfig({
    rules: {
      "no-restricted-globals": [
        "error",
        ...NETWORK_GLOBALS.map((name) => ({ name, message })),
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            ...NETWORK_BUILTINS.flatMap((name) => [name, `node:${name}`]),
            ...NETWORK_PACKAGES,
          ].map((name) => ({ name, message })),
        },
      ],
    },
  });
