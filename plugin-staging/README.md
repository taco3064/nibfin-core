# Nibfin plugin, staging copy

Test-only. It is not for users and is not submitted to the Claude plugin directory. It is
the plugin in `plugin/` with the same skills, pointed at the staging Worker, for Nibfin's
own tests. See [`plugin/README.md`](../plugin/README.md) for what the plugin does.

Add it from a checkout with `/plugin marketplace add <checkout>/plugin-staging`, then
`/plugin install nibfin-staging@nibfin-staging`.

The skills here are copies: change `plugin/skills/` and copy them over.
