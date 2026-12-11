// Plans a stage's deploy from its synthesized cloud assembly:
// `tsx bin/deploy-waves.ts <stage> <cdk.out> <file>`. Appends the plan to the file, which is
// $GITHUB_OUTPUT in the deploy workflow: see `waveOutputs`.

import { appendFileSync } from "node:fs";

import { CloudAssembly } from "aws-cdk-lib/cx-api";

import { STAGES } from "../src/config/stages.ts";
import { selectStage } from "../src/config/utils/select-stage.ts";
import { waveOutputs } from "../src/deploy-waves.ts";
import { inventory } from "../src/inventory.ts";

const [stageName, assemblyDirectory, outputFile] = process.argv.slice(2);
if (
  stageName === undefined ||
  assemblyDirectory === undefined ||
  outputFile === undefined
) {
  throw new Error(
    "Usage: deploy-waves.ts <stage> <cloud assembly directory> <output file>",
  );
}

const outputs = waveOutputs(
  selectStage(STAGES, stageName),
  inventory(new CloudAssembly(assemblyDirectory)),
);
appendFileSync(outputFile, outputs);
process.stdout.write(outputs);
