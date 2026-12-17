// The input field a gateway's caller puts a request's body in. Every driver takes the body under
// this name, and a domain's `call` route builds it from the route's own body, so the two read it
// from here.

/** The field of an operation's input that holds the request's body. Never a parameter's name. */
export const PAYLOAD_FIELD = "payload";
