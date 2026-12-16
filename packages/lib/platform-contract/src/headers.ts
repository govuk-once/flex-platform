// The headers one section of the platform sets and another reads. Each name is written here alone,
// so the two sides cannot come to differ.

/**
 * The request's trace ID. Whichever part of the platform answers a request sets it on the
 * response, and each part passes it on to the next with the request.
 */
export const CORRELATION_ID_HEADER = "x-correlation-id";

/** The part of the platform that answered a request itself, by name, on what it answered. */
export const REJECTED_BY_HEADER = "x-rejected-by";

/** The header the Frontdoor sends the caller token in, to the domain a request is routed to. */
export const CALLER_TOKEN_HEADER = "x-flex-secure";

/** The header the app sends a sealed value in. The one `x-flex-` header a caller may send. */
export const SEALED_HEADER = "x-flex-sealed";

/** The longest sealed value the Frontdoor reads, in characters. It refuses a longer one. */
export const SEALED_VALUE_MAX_LENGTH = 4096;

/** The header the Frontdoor sends the value in, decrypted, to the domain it was sealed for. */
export const UNSEALED_HEADER = "x-flex-unsealed";

/**
 * The header in which a test user lists the gateways whose mocks answer their request, and any
 * answers they chose, as `mockGatewaysHeader` in `@repo/platform-contract/mock-answers` writes it.
 */
export const MOCK_GATEWAYS_HEADER = "x-flex-mock-gateways";

/**
 * The longest choice of mocks the Frontdoor reads, in characters. It refuses a longer one, so the
 * caller token that holds the choice stays within the length a gateway reads.
 */
export const MOCK_GATEWAYS_MAX_LENGTH = 1024;

/**
 * The header a pipeline sends its token in to the pipeline API, as the token alone, with no
 * scheme. Not `Authorization`, which CloudFront replaces with its own signature for the origin.
 */
export const CI_TOKEN_HEADER = "x-flex-ci-token";
