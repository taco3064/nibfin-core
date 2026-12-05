# `src/workflows`

Renders the one workflow nibfin-core still commits, `nibfin-e2e-notify.yml`: when an
Issue with `delivered` closes, it asks nibfin-e2e to retest what the Issue touched
(Proposal R8.17), until Nibfin Plus takes that over (R13.3). Everything else Nibfin
runs goes through the App, the Worker and nibfin-host, with no workflow in a
repository (R4.32). The template is `templates/workflows/nibfin-e2e-notify.yml.eta`
at the repository root; it ships in the image at `/opt/nibfin/templates/workflows/`.
Its one step calls Core's JavaScript Action as `taco3064/nibfin-core/action@main`
(see `src/action/README.md`).

## Command

```
nibfin render-workflows
```

It prints one JSON object, `{ ".github/workflows/<file>": "<content>" }`, and exits 0.
It reads only the templates: no environment, token or network. It takes no argument;
an argument or a template error prints the reason to stderr, nothing to stdout, and
exits 1.

## The committed file

`npm run render:workflows` writes the render to `.github/workflows/`; it overwrites
the rendered name and deletes nothing. `core.test.ts` fails when the committed file
differs from its render. Edit the template, never the rendered file;
`.github/workflows/` changes by hand, so a template change that alters the file takes
the hand route too.

## Template syntax

The template uses [Eta](https://eta.js.org) with `autoEscape: false`,
`autoTrim: false` and a filter that throws on any value that is not set, so a misspelt
value fails instead of printing `undefined`. An unknown template or fragment throws
`EtaFileResolutionError`. Its one value is written `<%~ it.actionUses %>`, inline and
closed with a plain `%>` so the line keeps its newline. `<%` and `%>` appear nowhere
else; they do not collide with `${{`.
