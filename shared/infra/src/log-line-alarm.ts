import type { ReleaseEventName } from "@repo/shared-release";
import { Duration } from "aws-cdk-lib";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import {
  FilterPattern,
  type IFilterPattern,
  type ILogGroup,
  type JsonPattern,
  MetricFilter,
} from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";

import { RELEASE_METRIC_NAMESPACE } from "./names.ts";

const ALARM_PERIOD = Duration.minutes(5);

export interface LogLineAlarm {
  /** The alarm's construct ID. Its metric filter's is this and `Metric`. */
  readonly id: string;
  /** The lines to count. */
  readonly pattern: IFilterPattern;
  /** The alarm's name, and its metric's. */
  readonly name: string;
  readonly description: string;
}

/** The release workers' lines of any of these events. */
export function releaseEvents(
  ...events: readonly ReleaseEventName[]
): JsonPattern {
  return FilterPattern.any(
    ...events.map((event) =>
      FilterPattern.stringValue("$.telemetry.event", "=", event),
    ),
  );
}

/**
 * Counts a log group's lines that match a pattern, and alarms on any in five minutes. It has no
 * action until the platform has alerting. Built in `scope`, so a construct that had built the
 * two itself keeps their IDs.
 */
export function logLineAlarm(
  scope: Construct,
  logGroup: ILogGroup,
  alarm: LogLineAlarm,
): Alarm {
  const filter = new MetricFilter(scope, `${alarm.id}Metric`, {
    logGroup,
    filterPattern: alarm.pattern,
    metricNamespace: RELEASE_METRIC_NAMESPACE,
    metricName: alarm.name,
    metricValue: "1",
  });
  return new Alarm(scope, alarm.id, {
    alarmName: alarm.name,
    alarmDescription: alarm.description,
    metric: filter.metric({ statistic: "Sum", period: ALARM_PERIOD }),
    threshold: 1,
    comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    evaluationPeriods: 1,
    // The filter publishes nothing for a period with no such line.
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
}
