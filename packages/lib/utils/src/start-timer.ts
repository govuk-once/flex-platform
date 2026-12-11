export function startTimer(): () => number {
  const started = performance.now();
  return () => Math.round(performance.now() - started);
}
