// What a schedule's script is handed as `ctx.fetch`: the platform's own, held to the run. A request
// is aborted with the run, when the deadline nears or the run ends, as well as by any signal the
// script passes, on the request or in its options.
export function runFetch(run: AbortSignal): typeof fetch {
  return (input, init) => {
    const signals = [run];
    if (input instanceof Request) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);
    // The one place the runtime reaches the network itself, which the `service` preset otherwise
    // refuses. A script runs rarely and may call any number of services that publish no
    // description, so it is handed `fetch` rather than a driver's transport, and checks what it is
    // sent itself.
    // eslint-disable-next-line no-restricted-globals -- see above
    return fetch(input, { ...init, signal: AbortSignal.any(signals) });
  };
}
