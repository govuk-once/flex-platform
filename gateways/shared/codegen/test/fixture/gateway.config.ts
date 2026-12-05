import { defineGateway } from "@repo/gateway-config";

import { stub, stubDriver } from "./driver.ts";

// Loaded by the generated entry point the way a real gateway's configuration is.
export default defineGateway({
  id: "fixture",
  driver: stubDriver(),
  operations: {
    createUser: { log: { input: ["payload.email"] } },
  },
  schedules: {
    // Through the stub, so a test decides what a run does.
    tidy: {
      description: "Runs whatever the stub's schedule is",
      schedule: "cron(0 3 * * ? *)",
      run: (ctx) => stub.schedule(ctx),
    },
  },
});
