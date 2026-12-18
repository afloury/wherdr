// Late navigations: a navigation decided after an await (a request, a
// confirm) is dropped when the user went elsewhere meanwhile, so a late answer
// never moves them away from where they went since (docs/design.md, Instant
// interactions). Pages are compared by path: a query change on the same page
// (a sheet, a settings section) keeps it.
export function stayGuard(here: () => string) {
  const from = here()
  return <R>(go: () => R): R | undefined => (here() === from ? go() : undefined)
}

// Taken before the await, called after it:
// `const stay = whileHere(); const p = await launch(); if (p) stay(() => navigateTo(panePath(p.id)))`.
export const whileHere = () => stayGuard(() => useRouter().currentRoute.value.path)
