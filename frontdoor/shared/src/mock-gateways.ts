// A test user chooses which gateways' mocks answer their request with this header: the gateways'
// ids, separated by commas. The CloudFront Function refuses it where the environment has no mock
// gateways. Lambda@Edge signs the choice into the caller token for a test user alone, refuses it
// from anyone else, and never forwards the header.

/** The header in which a test user lists the gateways whose mocks answer their request. */
export const MOCK_GATEWAYS_HEADER = "x-flex-mock-gateways";
