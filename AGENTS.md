# Investa: agent rules

## Living spec (`spec/spec.md`)

`spec/spec.md` is the source of truth for this app (LiveSpec Format 0.1). **Use the `live-spec`
skill** for any change to behaviour, tests or the spec; it has the workflow, the `specc` commands
and the guardrails. Run `specc` as `python3 ../live-spec/skills/live-spec/scripts/specc.py` (or
`specc` on `PATH`).

- Every change that affects behavior, UI, data, storage, data sources or messages updates the spec
  **in the same change**, without being asked.
- Behavior groups are ranked by importance against `## Intent` (holdings, prices, totals, display
  and robustness first; features after). Put a new rule in the group it belongs to, and a new group
  where it ranks, not at the end.
- Record data sources, endpoints, limits and implementation choices as `[D<n>]`.
- Never guess when the spec and code disagree or a decision is open: raise a `[Q<n>]` in
  `## Open questions` and ask.
- End every change report with an `[S56]` line that you write yourself from what you changed,
  e.g. `Spec: added [R71], [E29]; changed [R40]; removed none. Open questions raised: none.`

## Also in the same change

- Test titles start with the bracketed spec IDs they cover, most specific first (e.g.
  `test('[E31] [R72] …')`). Run `npm test`, `npm run typecheck` and `specc check`.
- Update `README.md` when the file layout, setup or implementation notes change.
