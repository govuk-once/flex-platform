// The module the CloudFront Functions runtime provides by this name, as a default import. Only
// what the platform uses is declared.
declare module "cloudfront" {
  const cf: {
    /**
     * Writes a value into the request's access log record, as `viewer-request-log-data` from a
     * viewer request function.
     */
    logCustomData(value: string): void;
  };
  export default cf;
}
