// The input field a gateway's caller puts a request's body in. Every driver takes the body under
// this name, so whatever builds an operation's input outside the gateways reads it from here.

/** The field of an operation's input that holds the request's body. Never a parameter's name. */
export const PAYLOAD_FIELD = "payload";
