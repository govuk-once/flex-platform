// The function's two ports, as AWS calls: a read of the parameter that holds the distribution's
// ID, in the function's own region, and CloudFront's invalidation of the one path.

import {
  CloudFrontClient,
  CreateInvalidationCommand,
} from "@aws-sdk/client-cloudfront";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { JWKS_PATH } from "@repo/frontdoor-shared/jwks";

import type { InvalidationPorts } from "./handler.ts";
import type { JwksInvalidationConfig } from "./types.ts";

// Each try bounded, so a service that doesn't answer is a failure the function logs for itself,
// well inside its own timeout. Without throwOnRequestTimeout the SDK only logs a breach of
// requestTimeout.
const CLIENT = {
  maxAttempts: 2,
  requestHandler: {
    connectionTimeout: 1_000,
    requestTimeout: 5_000,
    throwOnRequestTimeout: true,
  },
} as const;

/** CloudFront is one service for every region, and its calls are signed for this one. */
const CLOUDFRONT_REGION = "us-east-1";

/**
 * Reads the distribution's ID. A parameter that isn't there is no distribution, which is nothing,
 * and never a failure: the distribution's stack writes the parameter once the distribution
 * exists.
 */
export function readDistributionId(
  ssm: Pick<SSMClient, "send">,
  parameter: string,
): () => Promise<string | undefined> {
  return async () => {
    try {
      const { Parameter } = await ssm.send(
        new GetParameterCommand({ Name: parameter }),
      );
      const id = Parameter?.Value;
      if (id === undefined || id === "") {
        throw new Error(`The parameter ${parameter} holds no distribution ID`);
      }
      return id;
    } catch (error) {
      if (error instanceof Error && error.name === "ParameterNotFound") {
        return undefined;
      }
      throw error;
    }
  };
}

/** Invalidates the key set's path, alone, on the distribution. */
export function invalidateKeySet(
  cloudfront: Pick<CloudFrontClient, "send">,
): (distributionId: string, reference: string) => Promise<string> {
  return async (distributionId, reference) => {
    const { Invalidation } = await cloudfront.send(
      new CreateInvalidationCommand({
        DistributionId: distributionId,
        InvalidationBatch: {
          CallerReference: reference,
          Paths: { Quantity: 1, Items: [JWKS_PATH] },
        },
      }),
    );
    if (Invalidation?.Id === undefined) {
      throw new Error("CloudFront answered with no invalidation");
    }
    return Invalidation.Id;
  };
}

export function awsPorts(
  config: JwksInvalidationConfig,
  region: string,
): InvalidationPorts {
  const ssm = new SSMClient({ ...CLIENT, region });
  const cloudfront = new CloudFrontClient({
    ...CLIENT,
    region: CLOUDFRONT_REGION,
  });
  return {
    distributionId: readDistributionId(ssm, config.distributionIdParameter),
    invalidate: invalidateKeySet(cloudfront),
  };
}
