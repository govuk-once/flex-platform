import { functionArn, PlatformLogGroup, roleArn } from "@repo/infra-constructs";
import { REJECTED_BY_HEADER } from "@repo/platform-contract/headers";
import { LIVE_ALIAS } from "@repo/platform-contract/live-alias";
import { Duration, Stack, Validations } from "aws-cdk-lib";
import {
  AccessLogField,
  AccessLogFormat,
  AuthorizationType,
  EndpointType,
  Integration,
  IntegrationType,
  LogGroupLogDestination,
  MethodLoggingLevel,
  ResponseType,
  RestApi,
} from "aws-cdk-lib/aws-apigateway";
import {
  Alarm,
  ComparisonOperator,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import {
  AccountPrincipal,
  AnyPrincipal,
  Effect,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import type { ILogGroup } from "aws-cdk-lib/aws-logs";
import { FilterPattern, MetricFilter } from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";

import {
  apiAccessLogGroupName,
  apiAlarmName,
  apiExecutionLogGroupName,
  apiMetricNamespace,
  apiName,
  domainFunctionName,
} from "./names.ts";

const STAGE_NAME = "default";

const AUTH_ERROR = { message: "Unauthorized", type: "auth_error" };
const TOO_MANY_REQUESTS = {
  message: "Too many requests",
  type: "client_error",
};
const SERVER_ERROR = { message: "Internal server error", type: "server_error" };

// API Gateway's own message for any other refusal, already a quoted JSON string. Its messages are
// fixed, so no caller's text reaches the body.
const CLIENT_ERROR =
  '{"message":$context.error.messageString,"type":"client_error"}';

const GATEWAY_RESPONSES = [
  [ResponseType.UNAUTHORIZED, JSON.stringify(AUTH_ERROR)],
  [ResponseType.ACCESS_DENIED, JSON.stringify(AUTH_ERROR)],
  [ResponseType.INVALID_SIGNATURE, JSON.stringify(AUTH_ERROR)],
  [ResponseType.MISSING_AUTHENTICATION_TOKEN, JSON.stringify(AUTH_ERROR)],
  [ResponseType.EXPIRED_TOKEN, JSON.stringify(AUTH_ERROR)],
  [ResponseType.THROTTLED, JSON.stringify(TOO_MANY_REQUESTS)],
  [ResponseType.DEFAULT_4XX, CLIENT_ERROR],
  [ResponseType.DEFAULT_5XX, JSON.stringify(SERVER_ERROR)],
] as const;

// One metric and one alarm on the refusals IAM authorisation makes, read from the access log's
// `errorResponseType`.
interface RefusalMonitor {
  /** The construct ID its filter and alarm are built from. */
  readonly id: string;
  /** The metric's name, and what follows the API's name in the alarm's name. */
  readonly name: string;
  /**
   * The refusals it counts, named by the same constants as the gateway responses above, so a
   * misspelt type can't leave a filter that never matches.
   */
  readonly types: readonly ResponseType[];
  /** A period breaches when it has at least this many refusals. */
  readonly threshold: number;
  /** What the alarm going off most likely means, as the first sentence of its description. */
  readonly describe: (names: {
    readonly environment: string;
    readonly domain: string;
  }) => string;
}

// Grouped by what each refusal most likely means.
const REFUSALS = {
  // No signature, or a valid one from anyone but the edge role: someone calling the API directly.
  bypassAttempts: {
    id: "BypassAttempts",
    name: "bypass-attempts",
    types: [
      ResponseType.MISSING_AUTHENTICATION_TOKEN,
      ResponseType.ACCESS_DENIED,
    ],
    // The host is in a public zone, so scanners find it. This alarm is for a sustained effort, not
    // that background.
    threshold: 10,
    describe: ({ environment, domain }) =>
      `Requests reached the ${domain} domain's API in ${environment} unsigned, or signed by someone other than the Frontdoor's edge role.`,
  },
  // A signature that doesn't verify: most likely the edge's own, gone wrong, though a direct caller
  // can send one too.
  signingFaults: {
    id: "SigningFaults",
    name: "signing-faults",
    types: [ResponseType.INVALID_SIGNATURE, ResponseType.EXPIRED_TOKEN],
    // A fault in the edge's signing refuses every request it sends, so any sustained count is one.
    threshold: 1,
    describe: ({ environment, domain }) =>
      `Requests reached the ${domain} domain's API in ${environment} with a signature that didn't verify, as the Frontdoor's would if its signing failed.`,
  },
} as const satisfies Record<string, RefusalMonitor>;

/** The API's alarms, one for each kind of refusal. */
export type ProxyApiAlarms = Readonly<Record<keyof typeof REFUSALS, Alarm>>;

const ALARM_PERIOD = Duration.minutes(5);

// An alarm needs this many periods in a row at its threshold, so one stray refusal never sets it
// off.
const ALARM_EVALUATION_PERIODS = 3;

const INVESTIGATING = `See the hosting page of the platform's docs, "Investigating an origin refusal alarm".`;

export interface ProxyApiProps {
  readonly environment: string;
  readonly domain: string;
  readonly edgeRole: {
    readonly account: string;
    readonly name: string;
  };
}

/**
 * One domain's API: every path and method, passed to the `live` alias of a function created
 * outside CloudFormation. The domain's own code routes each request. Its refusals are counted from
 * its access log, with an alarm on each kind.
 */
export class ProxyApi extends Construct {
  public readonly api: RestApi;
  /** An alarm on each kind of refusal, with no action until the platform has alerting. */
  public readonly alarms: ProxyApiAlarms;

  constructor(
    scope: Construct,
    id: string,
    { environment, domain, edgeRole }: ProxyApiProps,
  ) {
    super(scope, id);

    const stack = Stack.of(this);

    // Named as a condition, never as the principal: API Gateway refuses a policy naming a role that
    // doesn't exist yet.
    const edgeRoleArn = roleArn(stack, edgeRole.name, edgeRole.account);

    const accessLogs = new PlatformLogGroup(this, "AccessLogs", {
      logGroupName: apiAccessLogGroupName(environment, domain),
    });

    const api = new RestApi(this, "Api", {
      restApiName: apiName(environment, domain),
      disableExecuteApiEndpoint: true,
      endpointConfiguration: {
        types: [EndpointType.REGIONAL],
      },
      defaultMethodOptions: {
        authorizationType: AuthorizationType.IAM,
      },
      policy: new PolicyDocument({
        statements: [
          new PolicyStatement({
            effect: Effect.ALLOW,
            principals: [new AccountPrincipal(edgeRole.account)],
            actions: ["execute-api:Invoke"],
            resources: ["execute-api:/*"],
            conditions: {
              ArnEquals: { "aws:PrincipalArn": edgeRoleArn },
            },
          }),
          new PolicyStatement({
            effect: Effect.DENY,
            principals: [new AnyPrincipal()],
            actions: ["execute-api:Invoke"],
            resources: ["execute-api:/*"],
            conditions: {
              ArnNotEquals: { "aws:PrincipalArn": edgeRoleArn },
            },
          }),
        ],
      }),
      deployOptions: {
        stageName: STAGE_NAME,
        loggingLevel: MethodLoggingLevel.ERROR,
        accessLogDestination: new LogGroupLogDestination(accessLogs.logGroup),
        accessLogFormat: AccessLogFormat.custom(
          JSON.stringify({
            apiRequestId: AccessLogField.contextRequestId(),
            xrayTraceId: AccessLogField.contextXrayTraceId(),
            requestTime: AccessLogField.contextRequestTime(),
            httpMethod: AccessLogField.contextHttpMethod(),
            resourcePath: AccessLogField.contextResourcePath(),
            status: AccessLogField.contextStatus(),
            responseLength: AccessLogField.contextResponseLength(),
            responseLatency: AccessLogField.contextResponseLatency(),
            integrationLatency: AccessLogField.contextIntegrationLatency(),
            errorResponseType: AccessLogField.contextErrorResponseType(),
            // Who called, by the connection and by the signature, never by what the request says.
            sourceIp: AccessLogField.contextIdentitySourceIp(),
            callerAccount: AccessLogField.contextCallerAccountId(),
            callerArn: AccessLogField.contextIdentityUserArn(),
            environment,
            domain,
          }),
        ),
        tracingEnabled: true,
      },
    });

    // CDK always outputs the execute-api URL, even with that endpoint off, which would publish a URL
    // that never answers.
    api.node.tryRemoveChild("Endpoint");

    const executionLogs = new PlatformLogGroup(this, "ExecutionLogs", {
      logGroupName: apiExecutionLogGroupName(api.restApiId, STAGE_NAME),
    });
    // API Gateway's logging role may create log groups. The group exists before the stage can log,
    // so API Gateway never creates it first, which would fail this one's create.
    api.deploymentStage.node.addDependency(executionLogs);

    Validations.of(api).acknowledge(
      {
        id: "AwsSolutions-APIG2",
        reason:
          "Every request goes to the domain's own code, which validates it. The API has no request models to check against.",
      },
      {
        id: "AwsSolutions-APIG3",
        reason:
          "WAF runs at the Frontdoor. The resource policy and IAM authorisation refuse anything the Frontdoor's edge role didn't sign.",
      },
      {
        id: "AwsSolutions-COG4",
        reason:
          "The Frontdoor verifies the caller's Cognito token, then signs the request with SigV4, which IAM authorisation checks.",
      },
    );

    this.addRoutes(api, { stack, environment, domain });
    this.addGatewayResponses(api);

    this.api = api;

    this.alarms = {
      bypassAttempts: this.monitorRefusals(REFUSALS.bypassAttempts, {
        logGroup: accessLogs.logGroup,
        environment,
        domain,
      }),
      signingFaults: this.monitorRefusals(REFUSALS.signingFaults, {
        logGroup: accessLogs.logGroup,
        environment,
        domain,
      }),
    };
  }

  // Counts the access log's lines with one of the monitor's refusal types, and alarms on the count.
  private monitorRefusals(
    { id, name, types, threshold, describe }: RefusalMonitor,
    {
      logGroup,
      environment,
      domain,
    }: { logGroup: ILogGroup; environment: string; domain: string },
  ): Alarm {
    const filter = new MetricFilter(this, `${id}Metric`, {
      logGroup,
      filterPattern: FilterPattern.any(
        ...types.map(({ responseType }) =>
          FilterPattern.stringValue("$.errorResponseType", "=", responseType),
        ),
      ),
      metricNamespace: apiMetricNamespace(environment, domain),
      metricName: name,
      metricValue: "1",
    });

    return new Alarm(this, id, {
      alarmName: apiAlarmName(environment, domain, name),
      alarmDescription: `${describe({ environment, domain })} ${INVESTIGATING}`,
      metric: filter.metric({ statistic: "Sum", period: ALARM_PERIOD }),
      threshold,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: ALARM_EVALUATION_PERIODS,
      // The filter publishes nothing for a period with no refusals.
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }

  // The function isn't in any template, so the integration names its `live` alias by ARN and
  // invokes it through a role of the API's own. No permission on the function is needed.
  private addRoutes(
    api: RestApi,
    {
      stack,
      environment,
      domain,
    }: { stack: Stack; environment: string; domain: string },
  ): void {
    const liveFunction = functionArn(
      stack,
      `${domainFunctionName(environment, domain)}:${LIVE_ALIAS}`,
    );

    // With no condition on `aws:SourceAccount`: API Gateway doesn't send it when it assumes an
    // integration's role, so the condition refuses the role and every request gets a 500. A role
    // is set on an integration only by someone who may pass it, which no other account can.
    const role = new Role(this, "IntegrationRole", {
      assumedBy: new ServicePrincipal("apigateway.amazonaws.com"),
      inlinePolicies: {
        Invoke: new PolicyDocument({
          statements: [
            new PolicyStatement({
              effect: Effect.ALLOW,
              actions: ["lambda:InvokeFunction"],
              resources: [liveFunction],
            }),
          ],
        }),
      },
    });

    const integration = new Integration({
      type: IntegrationType.AWS_PROXY,
      integrationHttpMethod: "POST",
      uri: `arn:${stack.partition}:apigateway:${stack.region}:lambda:path/2015-03-31/functions/${liveFunction}/invocations`,
      options: { credentialsRole: role },
    });

    api.root.addMethod("ANY", integration);
    api.root.addProxy({ defaultIntegration: integration, anyMethod: true });
  }

  private addGatewayResponses(api: RestApi): void {
    for (const [type, body] of GATEWAY_RESPONSES) {
      api.addGatewayResponse(type.responseType, {
        type,
        // As the Frontdoor's own refusals say which part refused.
        responseHeaders: { [REJECTED_BY_HEADER]: "'api-gateway'" },
        templates: { "application/json": body },
      });
    }
  }
}
