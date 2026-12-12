// Whether rolldown leaves a module as an import: one of the named packages, or any module of one.
// A package whose name only starts with one of them, such as `pino-pretty` beside `pino`, is not.
export function externalTo(names: readonly string[]): (id: string) => boolean {
  return (id) => names.some((name) => id === name || id.startsWith(`${name}/`));
}
