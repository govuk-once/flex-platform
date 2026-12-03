// Where the runner starts the action, as `action.yml` names it. The runner runs this file as it
// is, with nothing installed, so nothing here or under it imports a package.

import { appendFileSync, readFileSync } from "node:fs";

import { run } from "./run.js";

process.exitCode = await run({
  env: process.env,
  readFile: (file) => readFileSync(file),
  appendFile: (file, text) => {
    appendFileSync(file, text);
  },
  print: (line) => {
    // `run.js` prints nothing it hasn't held to one line.
    console.log(line); // NOSONAR
  },
});
