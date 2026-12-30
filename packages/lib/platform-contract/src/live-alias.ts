// The alias of a domain's function. The release worker moves it, and the domain's API invokes
// nothing else, so the two read it from here.

/** The alias each release moves, and the only one a domain's API invokes. */
export const LIVE_ALIAS = "live";
