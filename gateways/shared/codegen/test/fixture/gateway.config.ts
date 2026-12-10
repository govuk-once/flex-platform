import { defineGateway } from "@repo/gateway-config";

import { stubDriver } from "./driver.ts";
import tidy from "./schedules/tidy.ts";

// Loaded by the generated entry point the way a real gateway's configuration is.
export default defineGateway({
  id: "fixture",
  driver: stubDriver(),
  operations: {
    createUser: { log: { input: ["payload.email"] } },
  },
  schedules: {
    tidy: {
      description: "Logs that it ran",
      schedule: "cron(0 3 * * ? *)",
      run: tidy,
    },
  },
});
