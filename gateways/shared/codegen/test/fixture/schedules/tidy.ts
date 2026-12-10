import type { ScheduleContext } from "@repo/gateway-core";

// The fixture's schedule: a line in the log, so a test that runs the bundle sees the script ran.
// It imports nothing of the gateway's, as a schedule's bundle holds this module alone.
export default function tidy(ctx: ScheduleContext<"none">): Promise<void> {
  ctx.log.info("The fixture's schedule ran");
  return Promise.resolve();
}
