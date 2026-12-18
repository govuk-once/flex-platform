import { checkDomain } from "./check-domain.ts";
import type { RefinedRoutes } from "./refine.ts";
import type { DomainConfig, DomainGateways, DomainRoutes } from "./types.ts";

// TypeScript infers Routes from the plain DomainConfig side, and the argument must also satisfy
// each route refined against its key. NoInfer keeps that second side out of inference, which
// would otherwise be inferring Routes from checks built on Routes.
//
// The configuration is checked here, as it is defined, so importing a domain's module is loading
// its configuration: a test, a CI command and a cold start all fail on the same problems.
export function defineDomain<
  const Routes extends DomainRoutes,
  const Gateways extends DomainGateways = Record<never, never>,
>(
  config: DomainConfig<Routes, Gateways> & {
    readonly routes: NoInfer<RefinedRoutes<Routes, Gateways>>;
  },
): DomainConfig<Routes, Gateways> {
  checkDomain(config);

  return config;
}
