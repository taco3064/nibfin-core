# Nibfin Core development

The layout, the checks, the Job image and browser support. For what Nibfin does and
how to use it, see the [website](https://nibfin.com/). There is no
release yet; the previous implementation is kept at the tag `legacy-2026-11-23`.

## Layout

| Path             | Responsibility |
| ---------------- | ----------------------------------------------------------- |
| `src/cli/`       | The `nibfin` command-line entry |
| `src/github/`    | GitHub state: Issues, pull requests and checks (#667) |
| `src/agent/`     | Runs the agent CLI (#668) |
| `src/config/`    | `.nibfin/settings.json`, role skill text and tools (#669) |
| `src/stages/`    | Delivery stages (#671–#673) |
| `src/route/`     | What runs next for an Issue, and its dispatch (#674) |
| `src/worker/`    | The Nibfin Worker: webhooks, job queue and host connections (#848) |
| `skills/`        | Role Skills, rewritten by #670 |
| `plugin/`        | The Claude Code plugin `nibfin`: Proposal and planning skills and MCP server |
| `plugin-staging/` | Test-only copy of the plugin against the staging Worker |
| `plugin-station/` | The Claude Code plugin `nibfin-station`: the skill that runs `gh nibfin` |
| `.claude-plugin/` | The marketplace users add to install `plugin/` and `plugin-station/` |
| `docs/`          | Development and Nibfin's own repositories |

Tests sit next to the code as `src/**/*.test.ts`.
Fuzz tests (fast-check) are the `*.fuzz.test.ts` files next to the code they cover; they
run with `npm test` on a fixed seed and run count, with no separate schedule.

Before a plugin change is submitted to the Claude plugin directory, check it with
`claude plugin validate ./plugin --profile directory`. `plugin-staging/skills/` is a copy
of `plugin/skills/`; change both together. Only `plugin/` is submitted to the directory:
`plugin-station/` runs `gh` on the user's machine, must not be submitted, and has no
staging copy.

## Development

Use Node.js 26 or later and npm.

```sh
npm ci
npm run check   # typecheck, lint, format check and dead-code check
npm test        # node:test with 100% line, branch and function coverage
npm run build   # compile src/ to dist/
node dist/cli/main.js --version
```

CI runs the same commands as the `verify` job on pull requests and pushes to `main`. On
pull requests, `verify` also builds the amd64 image from `Containerfile` and smoke-tests
it.

The dead-code check is `knip --production`: it leaves out test files, so it reports
unused files, exports and dependencies, and code that only tests call. A new way to
start Core (a new command or script entry file) is registered as an entry in
`knip.jsonc`.

## Image

Nibfin jobs run in one container image, built in the cloud by the `Image` workflow
(`.github/workflows/image.yml`). Hosts never build it.

- **When:** on every push to `main` that changes an image input (`Containerfile`,
  `.dockerignore`, `.npmrc`, the package manifests, `tsconfig*.json`, `src/`, `skills/`,
  `.github/scripts/retry-step.sh` or the workflow itself), and on manual dispatch.
- **What:** `node:26-bookworm-slim` with `git`, `gh`, `tini`, `uv`, the Claude CLI and
  `rulesync`, installed unmodified at their current release, plus the built `nibfin` CLI
  with its role skills.
  It also carries the system libraries and fonts Playwright's Chromium needs, installed
  by Playwright's own `install-deps chromium` at its current release (see Browsers).
  Everything runs as the non-root user `node` (uid 1000) in `/workspace`. The image
  holds no credentials.
  The image carries no Yarn or Corepack, because Node.js 26 and its official images no
  longer ship them; a project that needs them adds them in its `.nibfin/Containerfile`.
  The podman client and the gh apt repository's keyring are downloaded with up to 3
  retries and are still checked against the release's checksum and the signing key.
  The steps that download from the npm registry (`npm ci`, Playwright's system
  libraries, and the Claude CLI and `rulesync`) run with a 300 s limit per attempt and
  up to 3 retries, and fail the build with a message that names the step
  (`.github/scripts/retry-step.sh`).
- **Where:** `ghcr.io/taco3064/nibfin`, one multi-arch (amd64, arm64) image per run,
  tagged with the commit SHA and carrying a GitHub artifact attestation. Each
  architecture is smoke-tested before it is pushed. The run summary reports the digest.
- **`:main`:** the tag Nibfin's own Jobs pull (#674). A run on `main` moves it to its
  image only forward: when `:main` is absent, or its
  `org.opencontainers.image.revision` label names an ancestor of the commit (or the
  commit itself). Image runs of one ref queue instead of cancelling each other.
- **Workflows:** CI lints every workflow with actionlint (`.github/actionlint.yaml`).

Always pull by digest:

```sh
podman pull ghcr.io/taco3064/nibfin@sha256:<digest>
gh attestation verify oci://ghcr.io/taco3064/nibfin@sha256:<digest> \
  --repo taco3064/nibfin-core
```

GHCR creates the package as private on the first run, and the workflow token cannot change
that. After the first run, the Owner makes it public once: open the `nibfin` package on
GitHub, go to **Package settings**, and under **Danger Zone** choose **Change
visibility** → **Public**.

### Browsers

An agent in a Job can drive a headless Chromium with Playwright, for example to
screenshot a web UI at several viewport widths. The image has Chromium's system
libraries and fonts (Latin, emoji, CJK, Thai and a Unifont fallback) but no browser
and no Playwright package; the project brings both:

1. Pin `playwright` or `@playwright/test` in the project's `package.json` and
   lockfile; that version is the one the Job uses.
2. In the Job, run `npm ci`, then `npx playwright install chromium`. No root and no
   `--with-deps` are needed. For headless-only use,
   `npx playwright install --only-shell chromium` downloads only the headless shell
   (about 130 MB instead of about 340 MB).

Core sets `PLAYWRIGHT_BROWSERS_PATH` to `ms-playwright` in the tool cache
(`NIBFIN_TOOL_CACHE`) for the agent's run, so downloads persist across Jobs: a later Job
on the same Playwright version downloads nothing. Playwright itself removes builds
that the last installing project no longer uses, so after a version change the old
build is deleted; another repository on a different version downloads its build again.
Only Chromium is supported; Firefox and WebKit lack their system libraries.
