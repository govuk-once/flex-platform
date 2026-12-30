import { buildViewerRequestFunction } from "@repo/frontdoor-viewer-request/build";
import { cdkApp, PlatformCloudFrontFunction } from "@repo/infra-constructs";
import { App, Stack, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { assert } from "vitest";

import { Edge } from "../src/edge.ts";
import type { KeyKind } from "../src/key-kinds.ts";
import {
  keyRotationRoleName,
  viewerRequestFunctionName,
} from "../src/names.ts";
import { OriginRequestFunction } from "../src/origin-request-function.ts";
import { WrappingKey } from "../src/wrapping-key.ts";

export const ISSUERS = [
  {
    issuer: "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_example",
    clientIds: ["example-app-client"],
  },
];

export const ZONE = {
  zoneName: "sandbox.flex-edge.example",
  hostedZoneId: "Z100000000002",
};

export const ROUTES = {
  udp: "udp.sandbox.flex-domain00.example",
};

export const API_ACCOUNTS = ["100000000003"];

/** A function URL's host, as AWS generates one. */
export const JWKS_ORIGIN_HOST =
  "abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-2.on.aws";

export function stackIn(region: string, nag = false): Stack {
  const app = cdkApp();
  if (nag) Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return new Stack(app, "Test", {
    env: { account: "123456789012", region },
  });
}

/** The KMS key key rotation makes a kind's keys under. */
export function wrappingKeyIn(stack: Stack, kind: KeyKind): WrappingKey {
  return new WrappingKey(stack, "WrappingKey", {
    environment: "sandbox",
    kind,
    decryptRoleArns: [],
    rotationRoleArn: `arn:aws:iam::${stack.account}:role/${keyRotationRoleName("sandbox", kind)}`,
  });
}

// The functions are built in `functionsStack` when it is given, so a test can build the edge
// somewhere they refuse to be.
export function edgeIn(stack: Stack, functionsStack = stack): Edge {
  const viewerRequest = new PlatformCloudFrontFunction(
    functionsStack,
    "ViewerRequest",
    {
      functionName: viewerRequestFunctionName("sandbox"),
      code: buildViewerRequestFunction({
        issuers: ISSUERS,
        mockGateways: false,
      }),
    },
  );
  const originRequest = new OriginRequestFunction(
    functionsStack,
    "OriginRequest",
    {
      environment: "sandbox",
      issuers: ISSUERS,
      routes: ROUTES,
      apiAccounts: API_ACCOUNTS,
      mockGateways: null,
    },
  );
  return new Edge(stack, "Edge", {
    environment: "sandbox",
    zone: ZONE,
    viewerRequestFunction: viewerRequest.function,
    originRequestFunction: originRequest.version,
    jwksOriginHost: JWKS_ORIGIN_HOST,
  });
}

export function buildEdge(nag = false): {
  edge: Edge;
  app: App;
  stack: Stack;
} {
  const stack = stackIn("us-east-1", nag);
  const edge = edgeIn(stack);
  const app = stack.node.root;
  assert.instanceOf(app, App);
  return {
    edge,
    app,
    stack,
  };
}
