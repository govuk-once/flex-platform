// A Lambda function URL's event and result, as far as the platform's functions read and write
// them.

/** Lambda gives header names in lowercase, and a repeated header's values joined with commas. */
export interface FunctionUrlEvent {
  readonly rawPath: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** As the caller sent it, or in base64 when `isBase64Encoded` says so. A request may have none. */
  readonly body?: string;
  readonly isBase64Encoded?: boolean;
  readonly requestContext: {
    /** Lambda's own ID for the request. */
    readonly requestId: string;
    readonly http: { readonly method: string };
  };
}

/** What a function URL takes as its answer. */
export interface FunctionUrlResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
