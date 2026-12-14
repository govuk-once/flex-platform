/**
 * The header a pipeline sends its token in, as the token alone, with no scheme. Not
 * `Authorization`, which CloudFront replaces with its own signature for the origin. The CloudFront
 * Function reads it, and the pipeline API's function and the distribution name it.
 *
 * An entry of its own, `./ci-token`: the CloudFront Function bundles it, so it keeps to that
 * runtime and brings nothing else of this package with it.
 */
export const CI_TOKEN_HEADER = "x-flex-ci-token";
