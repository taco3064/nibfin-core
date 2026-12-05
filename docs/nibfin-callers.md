# Nibfin's own repositories: e2e notify and its setup

Nibfin's own repositories run on the Nibfin App, the Worker and nibfin-host like any
user (Proposal R5.6); the only difference is that their hosts take the newest
nibfin-core `main` image. They need no Nibfin workflow to deliver Issues.

nibfin-core commits one workflow, `.github/workflows/nibfin-e2e-notify.yml`: when an
Issue with `delivered` closes, one step of Core's JavaScript Action
(`taco3064/nibfin-core/action@main`, `command: repository-dispatch`, see
`src/action/README.md`) asks nibfin-e2e to retest it (`repository_dispatch` type
`issue-delivered`, payload `repository` and `issue`). It stays until Nibfin Plus takes
over the retest (R8.17, R13.3).

The file is rendered from `templates/workflows/` by `npm run render:workflows` (see
`src/workflows/README.md`). Edit the template, not the file: `npm test` fails when the
committed file differs from its render. Like any `.github/workflows/` change, such an
edit is delivered by hand.

## Hand setup

Nothing below is done by Nibfin; the Owner does it once.

- Secret `NIBFIN_GITHUB_TOKEN` in nibfin-core: the gh login token of the Nibfin
  account, which sends the `repository_dispatch` to nibfin-e2e.
