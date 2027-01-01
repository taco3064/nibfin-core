# Nibfin Worker

One Cloudflare Worker that serves every installation of the shared Nibfin App (Proposal
R1.1, R2.10). GitHub sends the App's webhooks to it; the Worker checks them, decides
which Issue to wake, queues the work and hands it to the connected hosts of that
installation over WebSocket (R4.54–R4.58). It also mints installation tokens for the
hosts that cover a job's repository and the repositories its user registered in the same
installation (R4.33). A registration code can name repositories, which limits its
station to them ("Registration codes"). It reads one setting from a repository's `.nibfin/settings.json`: how long a
host may be offline before its job is taken back (R7.14, "Offline limit"). It writes to
GitHub only for `init` and to answer a `pending` Issue, both with the user's token (see
"Init" and "Exclusion"), and to announce a new Proposal version (see "Projects and
Proposals"). It keeps no delivery state: Core still decides each stage from GitHub (R1.18,
R4.35).

Each installation has its own Durable Object (`NibfinQueue`, named
`installation:<installation id>`), so one installation's hosts, registrations, queue and
records are stored apart and no request for one reads another's (R2.13, R4.31). An
object holds only what R2.12 lists: projects and their Proposals with every version and
its editor (see "Projects and Proposals"), registered repositories and who registered them
(under both the repository and the user), with GitHub's id of each repository,
hosts and the SHA-256 of their keys, the repositories of each station limited to
repositories (`named:`), queued and running jobs and the 24-hour job records,
besides the queue's own bookkeeping, unspent registration codes' hashes, what was read of
offline limits and the App's bot account, and whether the installation is suspended
(`meta:suspended`). Two indexes are derived from what was read of offline limits and
hold nothing else: the registered repositories by when they are due to be read (`due:`),
and the problem codes of their settings, for the admin (`diag:`) and for each user who
registered them (`diagu:`). A queued or running job also keeps its Issue's title, when the
delivery or the `POST /jobs` wake that queued it carried one; no other place stores a
title. It keeps no account or installation record.
For the usage counts it also keeps the last day it counted (`meta:counted`); the counts
themselves, numbers only, are in one more object of the class, named `usage` (see "Usage
counts").
The single object `queue` that earlier versions used is not read.

The Nibfin image ships the bundle and its config in `/opt/nibfin/worker/`
(`index.js`, `wrangler.jsonc`) (R2.5), and no `wrangler`: only the Owner's release flow
deploys the Worker (see "Deploying"), and `gh nibfin upgrade` deploys none. Next to them,
`build.json` is `{"build": "<commit>"}`: the 40-hex nibfin-core commit the bundle was
built from, the same value the bundle answers as `build` on `/live` (R5.93).
`wrangler.jsonc` does not reference `build.json`, so deploying does not upload it.

## Settings

A deployment has these settings. A missing one is
`500 WORKER_CONFIG_MISSING`, naming the variable but never its value. Every route needs
the first three; only the MCP and OAuth routes (see "MCP") need the last two, so
without them the Worker keeps dispatching.

| Name | Kind | Value |
| --- | --- | --- |
| `NIBFIN_APP_CLIENT_ID` | secret | The App's client ID (JWT issuer) |
| `NIBFIN_APP_PRIVATE_KEY` | secret | The App key, PKCS#1 as GitHub issues it, or PKCS#8 |
| `NIBFIN_WEBHOOK_SECRET` | secret | The App's webhook secret |
| `NIBFIN_APP_CLIENT_SECRET` | secret | A client secret of the App, for the MCP sign-in |
| `NIBFIN_MCP_GRANT_KEY` | secret | Random text of at least 32 characters that protects the stored MCP grants; a shorter one counts as missing |

Generate the grant key with `openssl rand -base64 32`, one for staging and one for
production. The preview Worker has production's key and client secret, because it reaches
production's objects, which read their own Worker's. Changing a key ends every MCP
sign-in and every dynamic client registration made with it.

The binding `QUEUE` (class `NibfinQueue`, SQLite-backed) comes from `wrangler.jsonc`.
The App key, the webhook secret, the client secret and the grant key exist only as
Worker secrets (R1.17). The client ID is no
secret, but it is set as one too: a deploy replaces a Worker's vars and never deletes its
secrets, so no deploy drops a setting. "Deploying" has the commands.

`NIBFIN_ONLY_USER` limits a deployment to one user: it is the GitHub user id of the only
user served, on the MCP paths and `GET /live` alone (see "Deploying"). Only the preview
Worker has it. It is not secret, and is a variable in `wrangler.jsonc`, so that every
deploy sets it and none can leave it out. A value that is no user id (a positive integer
of at most 16 digits), an empty one included, is `500 WORKER_CONFIG_MISSING` on every
path, so that a mistake never opens the deployment to everyone. Without it every user and
path is served.

One more setting is optional and not secret: `NIBFIN_LIVE_INSTALLATION`, the id of the
Owner's installation, whose slots `/live` summarizes (see "Live summary"). It is set as a
secret too, so that a deploy keeps it. A value that is no installation id (a positive
integer of at most 16 digits) counts as unset and logs `LIVE_INSTALLATION_INVALID`.

Another optional, not secret setting is `NIBFIN_MCP_APP_URL`: the `https:` URL of the
in-chat view gh-nibfin publishes, for example
`https://nibfin.com/mcp-app/dashboard.html` (see "In-chat view"). It is
set as a secret too, so that a deploy keeps it. A value that is no absolute `https:` URL
counts as unset and logs `MCP_APP_URL_INVALID`, never the value.

`NIBFIN_DOCS_URL` is also optional and not secret: the `https:` URL of the docs site's
`llms-full.txt`, which the MCP docs tools read, for example
`https://nibfin.com/llms-full.txt` (see "Docs" under "MCP"). It is set
as a secret too, so that a deploy keeps it. A value that is no absolute `https:` URL
counts as unset and logs `DOCS_URL_INVALID`, never the value.

**Once it is set, `/live` shows to anyone the repository names and Issue titles of the
Owner's busy slots in that installation, private repositories included.** It never shows
those of the installation's other users. An organization's installation gives no summary.

## Deploying

There are three deployments, environments of `wrangler.jsonc`, deployed as three Workers
with different names in the Owner's Cloudflare account. Staging and production each have
their own Durable Object data (R8.39); the preview Worker has none and uses
production's (R8.46):

| Target | Worker name | Account |
| --- | --- | --- |
| `staging` | `nibfin-worker-staging` | The Owner's account |
| `production` | `nibfin-worker` | The Owner's account |
| `preview` | `nibfin-worker-preview` | The Owner's account |

Production is served at `https://mcp.nibfin.com` through a Custom Domain declared under
`env.production` in `wrangler.jsonc`, and its workers.dev URL stays on. Staging is on
workers.dev only. The production `CLOUDFLARE_API_TOKEN` needs Cloudflare's Custom Domain
permissions on the nibfin.com zone.

**The preview Worker** lets the Owner try the MCP tools of `main` on real projects, jobs
and Proposals before a release (R8.45). It does not replace the end-to-end gate, is on
workers.dev only, and `gh nibfin`, the plugins and the website never name it.

- **Its writes are real.** Its `QUEUE` binding is production's `NibfinQueue`
  (`script_name`), so a change made through it is a change to production's data.
- **Its objects run the released code.** Only the code in front of them is that of
  `main`; a tool that calls an object route production does not have yet fails until the
  release.
- **One user** (R8.47): `NIBFIN_ONLY_USER` names them. Another user's sign-in returns to
  the client with `access_denied` and stores no grant, their code or refresh token is
  `invalid_grant`, and their token on `/mcp` is the `401` of an invalid token. A request
  without a sign-in is answered as on any deployment.
- **Its paths** are `/mcp`, the sign-in paths with their discovery documents (see "MCP")
  and `GET /live`. Every other path, `/webhook` included, is `404 NOT_FOUND` before any
  object is asked.
- **It needs** its own callback URL on the production App and production's five required
  settings (see "Setting up a deployment").

The release flow deploys to staging first and to production after the end-to-end gate. It
deploys what one image digest holds, so the released Worker is the one in the verified
image (R8.36):

```sh
npm ci
npm run deploy:worker -- <staging|production|preview> <image>@sha256:<digest>
```

In this repository the workflow `worker.yml` runs it: `image.yml` calls it for `staging`
after every image of `main`, and a Release `vX.Y.Z` of the release flow starts it for
`production` with the digest an e2e gate verified (the evidence run of that release), which
the Release body names. `image.yml` also starts it for `preview` after every image of
`main`, as a run of its own, so that a failed preview deploy does not fail the Image run.
The Owner can also run it by hand.

The same Release also publishes `server.json` (next to this README) to the official MCP
Registry as `io.github.taco3064/nibfin`, with the Release's version in place of the file's
`version` (`.github/workflows/release-worker.yml`, signed in with the workflow's GitHub OIDC
token). Change the listing's description, links or icon in that file. `staging` and
`production` each have a GitHub Environment of the same name; the job for `preview` runs in
`production`'s, without a deployment record, so the preview Worker gets production's values.
Each Environment holds `CLOUDFLARE_API_TOKEN` and the secret settings below as secrets, and
`CLOUDFLARE_ACCOUNT_ID`, `NIBFIN_APP_CLIENT_ID`, `NIBFIN_LIVE_INSTALLATION`,
`NIBFIN_MCP_APP_URL` and `NIBFIN_DOCS_URL` as variables. After each deploy the workflow
writes every setting the Environment holds to the Worker with `wrangler secret bulk`; one it
does not hold is left as it is on the Worker.

The script (`.github/scripts/deploy-worker.sh`) needs Docker and reads
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` of the Owner's account from the
environment (each Environment still holds both values). It deploys the image's bundle and config unchanged, and nothing unless the
image's `org.opencontainers.image.revision` label, `build.json` and the bundle name the
same commit. `build` on the deployed Worker's `/live` is therefore that revision.

A new deployment needs its settings once, after its first deploy; until then it answers
`500 WORKER_CONFIG_MISSING`. Each value is read from standard input, so it is never an
argument. With the same two Cloudflare variables, for `staging` or `production`:

```sh
npx wrangler secret put NIBFIN_APP_CLIENT_ID --config src/worker/wrangler.jsonc --env <target> < client-id-file
npx wrangler secret put NIBFIN_APP_PRIVATE_KEY --config src/worker/wrangler.jsonc --env <target> < private-key.pem
npx wrangler secret put NIBFIN_WEBHOOK_SECRET --config src/worker/wrangler.jsonc --env <target> < webhook-secret-file
# For the MCP sign-in:
npx wrangler secret put NIBFIN_APP_CLIENT_SECRET --config src/worker/wrangler.jsonc --env <target> < client-secret-file
openssl rand -base64 32 | npx wrangler secret put NIBFIN_MCP_GRANT_KEY --config src/worker/wrangler.jsonc --env <target>
# Optional:
npx wrangler secret put NIBFIN_LIVE_INSTALLATION --config src/worker/wrangler.jsonc --env <target> < installation-id-file
npx wrangler secret put NIBFIN_MCP_APP_URL --config src/worker/wrangler.jsonc --env <target> < mcp-app-url-file
npx wrangler secret put NIBFIN_DOCS_URL --config src/worker/wrangler.jsonc --env <target> < docs-url-file
```

## Compatibility

A new Worker must work with the latest released nibfin-host, as users are not asked to
upgrade with it (R8.39). `host-compat.test.ts` drives the Worker with a record of that
host's messages and paths, `host-protocol/*.json`: `hello`, the sign of life, the job,
the token and `done` calls, the wake it relays, and a `stop` and its ack. **A Worker
change must keep that test green for the latest released host.** A release that ships a
new host replaces the record with the messages of that release.

Until the first release with the shared Worker, which becomes the baseline, the record is
of the `main` host. The per-user host of v0.1.0 is not supported: it connects without an
installation, and its users reinstall for the shared App anyway (the Owner's decision of
2026-12-10).

## Request shape

Apart from the MCP and OAuth paths (see "MCP"), only seven paths are at the root:
`GET /` (and `HEAD /`), which redirects to the website's
[Use with Claude](https://nibfin.com/mcp/) page, `POST /webhook`, `GET /live`,
`GET /installations`
(see "Users of an installation"), `GET /installed` (see "Installation read-back"),
`GET /usage` (see "Usage counts") and `/exclusion` (see "Exclusion"). **Every other endpoint
names the installation it is for in its path**:
`/installations/{installation_id}` followed by the path in "Endpoints", for example
`PUT /installations/123/repos/octo/app` or `GET /installations/123/hosts/connect`. The id
is the installation's GitHub id, a positive integer of at most 16 digits; anything else,
and any of those paths without the prefix, is `404 NOT_FOUND`.

A webhook names its installation in the payload's `installation.id`. A signed delivery
without one is answered `200 {state: "ignored", code: "INSTALLATION_MISSING"}` and goes no
further; one for an installation that registered nothing is ignored and stores nothing.
The one exception is a user revoking the App (see "Webhooks").

## Credentials

- **user token** (`Authorization: Bearer`): `POST /hosts` without a `code`, `/repos`
  (the `init` routes included), `GET /hosts`, `DELETE /hosts/{user_id}/{name}`,
  `GET /status` (see "Status with a user token"), `GET /installations`, `GET /installed`,
  `GET /usage`, `/exclusion`, `POST /hosts/{user_id}/{name}/commands` and
  `GET /commands/{id}`. It is a user
  access token of the Nibfin App itself (R5.104), which starts
  with `ghu_`. Any other token (a gh login token, a personal access token, an
  installation token) is `401 USER_TOKEN_REQUIRED` before GitHub is asked anything. The
  installation must exist (`GET /app/installations/{id}`, else
  `404 INSTALLATION_UNKNOWN`) and be one the token reaches (`GET /user/installations`,
  which lists only this App's, at most 3 pages of 100), else `403 NOT_IN_INSTALLATION`.
  So the account, organization members, outside collaborators and collaborators on a
  personal account's repository all share the installation (R5.57). `PUT /repos` and
  `GET /installations` skip the installation read. The token is used for that request
  only and never stored, logged or forwarded.
- **installation token for an announcement**: minted for a project's repositories only,
  with `contents: write` and nothing else, used to list them and send their events, and
  never stored, logged or returned (see "Projects and Proposals").
- **admin's user token**: `POST /hosts/codes`. The same checks, and the user must be the
  installation's **admin** (R5.99): the account of a personal installation, or an active
  admin of the organization (`GET /user/memberships/orgs/{org}`, which needs the App's
  organization permission "Members: read"), else `403 NOT_ADMIN`.
- **host key** (`Authorization: Bearer`): every other endpoint under the installation.
  `POST /hosts` returns it once; only its SHA-256 is stored, and it is valid in that
  installation only. The key of a host registered with a code reaches only
  `GET /hosts/connect`, `DELETE /hosts/self`, `POST /jobs/{id}/token`,
  `GET /jobs/{id}/proposal` and `POST /jobs/{id}/done`. When the code named
  repositories, the key also reaches `POST /jobs` and `POST /jobs/{id}/limit`, each only
  for its repositories (see "Registration codes").
- **registration code** (`code` in the body): `POST /hosts`, instead of a user token (see
  "Registration codes").
- **webhook signature**: `/webhook` needs a valid `X-Hub-Signature-256`.

## Endpoints

`/`, `/webhook`, `/live`, `/installations`, `/installed`, `/usage` and `/exclusion` are at
the root; every other path below comes after
`/installations/{installation_id}`. A deployment that names one user (the preview Worker)
serves only `GET /live` and the paths of "MCP", and answers every other path
`404 NOT_FOUND`.

| Method and path | Credential | Answer |
| --- | --- | --- |
| `GET /` and `HEAD /` | none | `301` to `https://nibfin.com/mcp/`; every other method is `404 NOT_FOUND` |
| `POST /webhook` | signature | `202 {state: "queued" \| "merged", id}` or `200 {state: "ignored", code}` |
| `GET /live` | none | `{build}`, with the fields of "Live summary" when one is shown; `X-Robots-Tag: noindex` keeps it out of search engines |
| `GET /installed?account=&repo=` | user token | see "Installation read-back" |
| `GET /usage?from=&to=` | the App owner's user token | see "Usage counts" |
| `GET /exclusion?repo=<owner>/<name>&issue=<n>` | user token | see "Exclusion" |
| `POST /exclusion` `{repo, issue, ref, option}` or `{repo, issue, ref, reply}` | user token | see "Exclusion" |
| `GET /installations` | user token | `{installations: [{id, account: {login, type}, repos, hosts}], complete}` |
| `POST /hosts` `{name}` | user token | `201 {host, key}`; a host already registered gets a new key, and its old key and sockets stop |
| `POST /hosts` `{name, code}` | registration code | `201 {host, key}`; the code is spent. A registered host is never replaced |
| `POST /hosts/codes` `{repos?: ["<owner>/<name>"]}` | admin's user token | `201 {code, expires_at}`, with `repos` when the request named some (see "Registration codes") |
| `GET /hosts` | user token | `{hosts: [{user_id, name, login, code, repos?, online, created_at}]}`: the user's own, and every host for the admin. Only a station limited to repositories has `repos` |
| `DELETE /hosts/{user_id}/{name}` | user token | `{state: "revoked"}`, with the effects of `DELETE /hosts/self`; another user's host only for the admin, else `403 NOT_ADMIN` |
| `POST /hosts/{user_id}/{name}/commands` `{command, value, mode}` | user token | `201 {id, state: "pending", ...}` or `200 {state: "run_on_host", reason, command}`, see "Host commands" |
| `GET /commands/{id}` | user token | the record of the caller's command, with `state` `pending` or `finished`; when pending, `progress` and `message`; when finished, `outcome`; `picked_up_at` once the pickup is reported (see "Host commands"), else `404 COMMAND_NOT_FOUND` |
| `POST /hosts/commands/{id}/done` `{result}` | host key | `{state: "done"}`; a host registered with a code gets `403 HOST_NOT_ALLOWED` |
| `POST /hosts/commands/{id}/started` `{started_at}` | host key | `{state: "started"}`; `400 COMMAND_START_INVALID`; a host registered with a code gets `403 HOST_NOT_ALLOWED` |
| `DELETE /hosts/self` | host key | `{state: "revoked"}`; its sockets close, its unfinished jobs go back to their place, its stop notices are removed and its pending commands end |
| `GET /hosts/connect` | host key | WebSocket upgrade |
| `POST /jobs` `{repo, issue, stage, reason?, assignee?, title?}`, or `{repo, stage: "verify", verifyStage?}` | host key | as `/webhook`; Core's wake after a stage (R4.32), or of the repository's verification job. `title` is the Issue's title for `/live`; one that is not a string, is blank or is over 256 characters is ignored, as is one on a `verify` wake, and never refuses the wake |
| `POST /jobs/{id}/done` `{result}` | host key | `{state: "done"}`, also for an id already done or taken back (see "Offline hosts") |
| `POST /jobs/{id}/limit` `{minutes}` | host key | `{state: "limit"}`, for a verification pass running on that host (see "Stage limits"); else `JOB_NOT_YOURS` or `JOB_INVALID` |
| `POST /jobs/{id}/token` | host key | `{token, expires_at, bot: {login, id}}`; the token's repositories are below |
| `GET /jobs/{id}/proposal` | host key | `{proposal: null}` or `{proposal: {project: {id, name}, version, markdown}}`, see "Projects and Proposals" |
| `GET /status` | host key or user token | `{hosts: [{name, login, online, slots, verification, shared, busy, jobLimit?, sharesPlaces?}], slots, shared, providers, verification, queued, running, jobs, records, diagnostics}`, see "Job counts", "Status jobs", "Status with a user token" and "Offline limit" |
| `PUT /repos/{owner}/{repo}` | user token | `{state: "registered", repo}` |
| `DELETE /repos/{owner}/{repo}` | user token | `{state: "unregistered", repo}` |
| `GET /repos` | user token | `{repos: [{repo, by, at}]}` |
| `POST /repos` `{rules: [{repo, ids}]}` | user token | `{repos, proposals}`: `repos` as `GET /repos`, and for each asked repository (`repo` is its GitHub id) `{repo, version, rules: [{id, deleted}]}` with the ids the latest Proposal of its project holds, `{repo, unchecked: "project" \| "version"}` or `{repo, failed: <code>}`; publishing asks both at once, see "Publishing a plan" |
| `POST /repos/{owner}/{repo}/init/plan` `{discovery?}` | user token | `{state: "planned", repo, installation, admin, steps, notes, stations, hash, discovery?}`, see "Init" |
| `POST /repos/{owner}/{repo}/init/apply` `{hash, discovery?}` | user token | `{state: "applied" \| "partial", steps: [{id, done}], used, discovery?}` |
| `POST /repos/{owner}/{repo}/init/readback` `{discovery?}` | user token | `{state: "confirmed", …, visibility, steps: [{id, confirmed, state, problem}]}`, for an admin also the settings and ruleset fields, see "Init" |
| `POST /projects/{project id}/import` | user token with write on a project repository | markdown body: `{version, matches}`; with `?check=1`, `{latest, added, sections, rules, deleted}` and nothing written (see "Projects and Proposals") |
| `PUT /projects/{project id}/import/parts/{n}?of=<N>` | user token with write on a project repository | one part of a file as the body: what it held, see "Import in parts" |
| `POST /projects/{project id}/import?staged=<sha256>` | user token with write on a project repository | no body: imports the staged file, `{version, matches}` |

`build` on `/live` is the nibfin-core commit the bundle was built from (R5.93), inserted at
build time; a bundle built without one (tests, `wrangler dev`) answers `build: null`.

## Live summary

With `NIBFIN_LIVE_INSTALLATION` set, `GET /live` also answers a read-only summary of that
one installation, in the shape the website's Live Worker reads (R9.57):

```json
{
  "build": "<commit>",
  "hosts": { "online": 1, "total": 2 },
  "slots": { "claude": { "total": 2, "busy": 1 } },
  "shared": { "total": 2, "busy": 1 },
  "providers": { "claude": { "busy": 1 } },
  "verification": { "total": 1, "busy": 0 },
  "queued": 1,
  "running": 1,
  "jobs": [
    { "provider": "claude", "repo": "octo/app", "issue": 5, "title": "Add a page",
      "stage": "deliver" }
  ]
}
```

It covers only the installation's account user, the Owner:

- `hosts`, `shared`, `providers`, `slots` and `verification`: the Owner's own hosts,
  those registered with a code the Owner created included; the job places of those limited
  to repositories are counted when they take agent jobs, and a place that runs another
  user's job shows as idle. The busy and idle job slots
  are those of `shared`: `busy`, and `total` less `busy` (never below 0), see "Job
  counts".
- A job that waits on its station for a place (`STATION_FULL`, see "Status jobs")
  counts in `queued`, not in `running` or any busy count, and `jobs` does not list it.
- `queued`, `running` and `jobs`: only jobs of repositories the Owner registered that are
  the Owner's (the first Assignee, or the user whose host a job was taken back from), have
  no Assignee, or are verification stages. A running one counts only on an Owner's host;
  one that waits on a station counts as queued, whoever the station's user is.
  Another user's job is never counted or listed, also in a repository both registered.
- `jobs` lists each busy job slot, in arrival order, with its job's `provider`.
  `title` is absent when the Worker has none: the wake came through a nibfin-host or an
  image that sends no title, the job was queued before the Worker read titles from
  `POST /jobs`, or the title is blank or over 256 characters. It is untrusted text: a
  reader escapes it.

No host, slot, job or user id or name is in it, and nothing of another installation.
Answering starts and takes back no job. The account is read from GitHub once for each
instance of the installation's object and kept in memory; after a failed read no new one
is made for 60 seconds. The answer is `{build}` alone when no summary can be given: no
setting, an organization's installation (`LIVE_INSTALLATION_NOT_PERSONAL`), a failed read
or a failed object (`LIVE_UNAVAILABLE`).

## Installation read-back

`GET /installed?account=<login>&repo=<owner/name>[&repo=…]` tells `gh nibfin` what an
installation looks like to the calling user (R5.40, R5.80). `account` may be left out when
every `repo` has the same owner, and `repo` may be left out; at most 30 are accepted. Any
other query is `400 QUERY_INVALID`.

```json
{
  "account": "octo",
  "installed": true,
  "installation": { "id": 123, "account": { "login": "octo", "type": "User" },
    "repository_selection": "selected" },
  "repos": ["octo/app"],
  "complete": true,
  "pending": { "permissions": { "issues": "write" }, "events": ["push"] },
  "accept_url": "https://github.com/settings/installations/123"
}
```

- An account whose installation the token does not reach (at most 3 pages of 100 are read)
  answers `{account, installed: false}`.
- `repos` holds the asked repositories that the installation covers and the user has
  explicit access to (`GET /user/installations/{id}/repositories`, at most 3 pages of
  100). `complete` is `false` when an asked one was not found and not every repository
  was read.
- `pending` holds what the App asks for now (`GET /app`) and the installation has not
  accepted. An organization permission ("Members: read") does not apply to a personal
  account, so it is never pending there. `accept_url`, the installation's settings page,
  where its admin accepts what is pending, is present only when something is.

One request makes at most 28 GitHub requests, retries included, asks no installation's
object and stores nothing.

## Exclusion

The exclusion flow of a `pending` Issue (R5.20, R9.52–R9.56): why it stopped, and the
answer to the options of its repair record. The record and decision formats are Core's
(`../stages/README.md`, "Repair stage"). Every read and write of the Issue uses the
caller's user token, so GitHub holds it to the caller's own rights; only the App's slug
is read as the App, to tell Nibfin's comments (`<slug>[bot]`, R4.34). No installation
id is in the path, no Durable Object is asked and nothing is stored.

**Read.** `GET /exclusion` answers `{repo, issue, url, title, pending, paused, closed, state,
reason, category, done, advice, evidence, options, steps, bug_report, record, cause,
newest, you}`:

- `closed` is true when the Issue is closed;
- `state` is null without `pending`, otherwise by Core's reader rule `repairing`,
  `waiting-for-choice` or `needs-person`. A record that does not cover the current stop,
  or whose options are not 2–4 numbered ones with exactly one recommended, is
  `needs-person`. These are the names of this route, which `gh nibfin` reads; the MCP
  tool `exclusion` answers them as the views do, `repairing`, `choose` and `act`;
- `reason` of a stop that no record covers points to the pending comment. Without a
  current comment (`cause` is null: none, or one older than the last removal of
  `pending`) it says that no current comment explains the stop and names `resume`;
- `options` (`{number, title, consequence, issue_change, recommended}`) only for
  `waiting-for-choice`; `steps` (`{text, link?, command?}`) and `bug_report`
  (`{url, title, body}`) only for `needs-person`. Nothing is run for the user, who
  removes `pending` with `resume` (R9.55);
- `record` is `{id, url, for, ref}` of the record that covers the stop, and `cause` is
  `{key, url}` of the comment that explains it;
- of a stop with a current comment that no record covers, the MCP tool `exclusion` alone
  adds `older_record: {url, note, advice?, steps?}` when Nibfin's repair record is on the
  Issue and was last written before that comment. `note` says it may not fit this stop;
  `advice` and `steps` are there only for a `needs-person` record that has them. `record`,
  `advice` and `steps` stay null or empty, and neither this route nor the views carry it;
- `newest` is `{id, url, author, option}`, the newest comment after the record that Core
  can take as the decision (`option` null for the author's own words). The author's
  write access is not read;
- `you` is `{login, can_answer}`: answering needs write permission or higher (R9.56).

**Answer.** `POST /exclusion` takes the `ref` that was read and either `option` or
`reply`, the user's own words (R4.51). It writes, in this order:

1. the decision comment: for an option the marker `<!-- nibfin:decision option=N -->`
   and `Chose option N.`, for a reply its trimmed text. None when the caller's own newest
   comment already is that decision, and a retry first looks for the comment (R4.38);
2. removes `pause`, when present, then `pending`, as `resume` does. `pending` goes
   last, as Core takes the comments up to its removal.

It reads both back and answers `{written, comment: {id, url}, labels_removed,
read_back: {decision: {confirmed, newest}, labels: {confirmed, remaining}}}`; what does
not match is not confirmed. A call that failed part way can be sent again.

| Status | Code | When |
| --- | --- | --- |
| 400 | `QUERY_INVALID`, `BODY_INVALID` | another query or body |
| 400 | `REPLY_INVALID` | an empty reply, or one Core skips as a tool's (a leading hidden marker) |
| 400 | `OPTION_UNKNOWN` | the record does not list the option |
| 403 | `WRITE_PERMISSION_REQUIRED` | no write permission |
| 404 | `ISSUE_NOT_FOUND` | no such Issue, or the caller cannot see it |
| 409 | `NOT_PENDING` | the Issue has no `pending` |
| 409 | `NOT_WAITING_FOR_CHOICE` | the state is another one |
| 409 | `RECORD_CHANGED` | `ref` is not that of the current record |
| 409 | `ISSUE_HISTORY_TOO_LONG` | more than 3 pages of events or 4 of comments, 100 a page, which keeps a request within 50 subrequests |

`USER_TOKEN_*` (401) and `GITHUB_UNAVAILABLE` (502) are as elsewhere. A refusal writes
nothing.

## Usage counts

The Worker counts how much it is used, in numbers only (R2.16): one count for each
installation and UTC day, and one total for each day over all installations. Both hold:

- `jobs`: the runs that ended with a record, that is, reported `done` or stopped, counted
  on the UTC day they ended;
- `stages`: those runs by stage;
- `succeeded`, `issueClosed` and `failed`: the runs whose result is `success`, those
  stopped because their Issue was closed (`ISSUE_CLOSED`, not a failure), and all
  others (`JOB_STOPPED` included), so `jobs` is their sum. A count or total stored
  without `issueClosed` reads as 0 for it; its days are not counted again;
- `repos` and `hosts`: the distinct repositories and hosts of those runs. A total adds up
  the numbers of the installations.

A run taken back from an offline host, or queued again by a revoke, counts only once its
rerun ends. A run still in progress when the App is removed, or one that never ends, is
not counted. A run that crosses midnight counts on the day it ends.

**When a day is counted.** An installation's object counts a day from the job records it
keeps anyway, at its first request on a later day other than an `init` request (those keep
within the subrequest limit, and there is one send for each unsettled day), however much
later that is, or when the App is removed. There is no timer (R1.15), so a quiet installation is counted at its next
request. A count that cannot be written (`USAGE_COUNT_FAILED`) is tried again at the next
request. A day is dropped (`USAGE_DAY_DROPPED`) only when writing its count fails at a
request made more than 48 hours after the day started.

**What is stored.** The `usage` object holds only numbers, keyed by day and installation
id: no repository, host, user or Issue is named.

**Retention.** Each installation's daily counts are kept **400 days**, also after the App
is removed from the account: they stop growing on the removal day and stay until their
retention ends. The totals over all installations are never deleted. Counts expire by
day: the first count written on a later day deletes every installation's counts of the
days that have passed 400 days. A count that old is not stored (`USAGE_DAY_EXPIRED`).

**Reading.** Only the Owner reads the counts: the user account that owns the Nibfin App,
as `GET /app` names it, never a setting. `GET /usage?from=YYYY-MM-DD&to=YYYY-MM-DD` takes
the user access token of that account and covers at most 31 days; any other query is
`400 QUERY_INVALID`. Anyone else, and an App owned by an organization or enterprise, is
`403 NOT_APP_OWNER`, before any count is read. It is an Owner-only maintenance request
bounded by its date range, not an installation request (R2.15).

```json
{
  "from": "2026-12-09",
  "to": "2026-12-10",
  "totals": [
    { "day": "2026-12-10", "jobs": 3, "stages": { "shape": 1, "deliver": 2 },
      "succeeded": 1, "failed": 1, "issueClosed": 1, "repos": 2, "hosts": 2 }
  ],
  "counts": [
    { "day": "2026-12-10", "installation": 123, "jobs": 3,
      "stages": { "shape": 1, "deliver": 2 }, "succeeded": 1, "failed": 1,
      "issueClosed": 1, "repos": 2, "hosts": 2 }
  ]
}
```

Days are in order, and installations in id order within a day. A day without a count (no
run ended, or the day was dropped) is absent.

## Removal

- **The App is removed** (`installation` `deleted`): every stored row of the installation
  is deleted at once (projects, Proposals and their versions, hosts and their key hashes, registration codes, registrations, queued
  and running jobs with their titles, stop notices, records, offline limits, the bot and
  the suspension flag), and its hosts' sockets close with `4001 HOST_KEY_INVALID`. Nothing
  of it can be read afterwards, and a request still waiting for GitHub writes nothing
  back (`404 INSTALLATION_UNKNOWN`) (R2.14). The answer is `{state: "removed"}`. Only
  the daily usage counts stay, until their retention ends (see "Usage counts"); the days
  not yet counted, the removal day included, are counted first, and removal goes on when
  that fails.
- **A repository leaves the installation** (`installation_repositories` `removed`): every
  user's registration of it, its queued jobs and what was read of its offline limit are
  removed (R5.61). Its started jobs end or are taken back as usual; they get no token.
  It also leaves its project (R14.5), in the same storage write. A project that loses its
  last repository is kept: nobody can read it any more, and it is deleted with the
  installation. An import it holds in parts is
  deleted in that write. The answer is `{state: "withdrawn", repos}`.
- **Suspension** (`installation` `suspend` and `unsuspend`): the Worker reads the
  installation from GitHub and follows what it says, so deliveries out of order still end
  in the truth; when it cannot be read, the delivery's action counts. While suspended no
  job starts, and queued jobs, hosts and registrations are kept. The answer is
  `{state: "suspended"}` or `{state: "resumed"}`.

## Projects and Proposals

The Worker keeps projects and their Proposals (R14.5–R14.9, R14.12) in the
installation's object. `proposal/index.ts` holds the functions on them: create and rename
a project, attach and detach repositories, list projects, read the current Proposal or a
version, search it, list versions, compare two, apply a batch of edits, export and
import. `proposal/import-parts.ts` holds the import sent in parts. The routes below call
all of them; the MCP tools (see "MCP") call the routes.

Each route is under `/installations/{installation_id}` and takes a user access token of
the App. A body is a JSON object of at most 64 KiB, else `413 BODY_TOO_LARGE`; the body
of an import or of one of its parts is the markdown instead.

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /projects` | none | `projects` |
| `POST /projects` | `name`, `repo`, `preview?` | the project |
| `POST /projects/{id}/name` | `name`, `preview?` | the project |
| `PUT` / `DELETE /projects/{id}/repos` | `repo`, `preview?` | attach or detach: the project, and `repo`; `unchanged: true` when the repository already is as asked |
| `POST /projects/{id}/read` | `version?`, `sections?` or `ids?`, `cursor?` | a page of `sections` or `rules`, with `missing` |
| `POST /projects/{id}/search` | `query`, `version?`, `cursor?` | a page of `matches` |
| `POST /projects/{id}/edits` | `base`, `edits`, `impact?`, `preview?` | the version written with `recorded` (its impact or `null`), or what it would change with `impact` |
| `POST /projects/{id}/versions` | `from?`, or `version` with `cursor?` | a page of `versions`; with `version`, that version's impact |
| `POST /projects/{id}/diff` | `from`, `to` | the ids and sections that differ, and `texts` |
| `POST /projects/{id}/export` | `version?`, `cursor?` | a slice of `markdown` |
| `POST /projects/{id}/import` | the markdown itself | `{version, matches}`; with `?check=1`, `{latest, added, sections, rules, deleted}` and nothing written |
| `PUT /projects/{id}/import/parts/{n}?of=<N>` | part `n` of the markdown | `part`, `of`, `bytes`, `lines`, `total_bytes`, `total_lines`; the last part also the preview and `sha256` |
| `POST /projects/{id}/import?staged=<sha256>` | none | `{version, matches}` |

With `preview: true` a change runs every check of the write, answers what it would write
or refuses as the write would, and writes nothing.

**Edits.** A batch holds edits of these kinds: `addSection`, `editSection`,
`removeSection`, `addRule`, `editRule`, `deleteRule` and `addRecord`, which appends one
record to a section without resending the others. An edit of another kind, or with a
missing or mistyped field, is one of the `reasons`.

**Pages.** An answer holds about 48 KiB: whole sections while they fit (a larger one is
split between its blocks and records, marked `partial`), rules, search matches (at most
100) and versions as many as fit, and an export slice that ends at a line's end unless
one line is longer than a page. The slices joined are the export. `next` is the cursor
of the following page; it names the version, so one read stays on one version while
others edit. A read of chosen `sections` or `ids` sends them again, unchanged, with
`next`: the cursor is marked with that choice, and one sent without it or with another is
`422 CURSOR_INVALID`. A difference lists every id, and `texts` before and after as far as a page
holds them, with `texts_complete: false` when it stops early.

**A job's Proposal (R14.10).** `GET /jobs/{id}/proposal` gives the host a job runs on,
whoever owns the host, the latest version of the project that holds the job's repository,
as its markdown export. Any other job is `403 JOB_NOT_YOURS`. It is `{proposal: null}`
for a repository in no project, a project without a version, and a job that runs no agent
(`route`, `finish`, `verify`), so a host registered with a code that names no repository
receives none. A station limited to repositories receives the Proposal of its own agent
jobs, and is `403 REPO_NOT_SERVED` when the code creator's registration of the job's
repository is gone or the id GitHub answers for it is not in its list. The
repository's GitHub id, by which projects hold it, is read with a token narrowed to that
repository and `metadata: read`, which is neither answered, stored nor logged (at most
3 GitHub calls, none when the installation has no project). A failed read is an error,
never "no Proposal". The request writes nothing.

**Import (R14.12).** The route and the tool import only into a project without a version;
a project that has one is `409 PROJECT_NOT_EMPTY`, which names the latest version. The
body is the export format below, read up to the 1 MiB limit. The import becomes version 1,
and `matches` says whether the stored Proposal exports to exactly the imported bytes.

**Import in parts (R14.12).** A file too long for one call is sent in parts of at most
32 KiB of UTF-8, each ending with a newline, at most 64 of them. The installation keeps
one staged import for each project. Part 1 starts it and replaces an earlier one, whoever
sent that; parts 2, 3, … must follow in order, with the same `of` and from the same
GitHub user. Every part checks the caller's access and changes nothing in the project.
An accepted part answers its `part`, `of`, `bytes` and `lines` (newlines, as `wc -l`
counts them) and the totals so far. The last one also answers what `?check=1` answers for
the assembled file, and its `sha256`; for a file that is not valid it answers
`422 PROPOSAL_INVALID` with every reason, the counts and the `sha256`, and keeps the part.

A refused part leaves the staging and the project unchanged:

| Refusal | When |
| --- | --- |
| `400 ARGUMENT_INVALID` | `of` is not 1–64, or `n` not 1 to `of` |
| `422 IMPORT_PART_INVALID` | The part is empty, over 32 KiB, not UTF-8 or does not end with a newline |
| `422 PROPOSAL_INVALID` | The total would pass 1 MiB |
| `409 IMPORT_NOT_STAGED` | A part after the first without a staging |
| `409 IMPORT_PART_OUT_OF_ORDER` | A part sent twice or skipped ahead, or another `of`; with `received`, `of` and the totals |
| `409 IMPORT_STAGED_BY_ANOTHER` | A part after the first from another user |

`?staged=<sha256>` runs every check of an import and writes version 1, for any user with
write, who is recorded as its editor. Without a staging it is `409 IMPORT_NOT_STAGED`; an
incomplete one, or one with another hash, is `409 IMPORT_STAGING_CHANGED`. It takes no
`check=1`.

The staged parts are part of the project's Proposal. They are deleted in the same write
as version 1, however that is written, when part 1 is sent again, when the project's last
repository leaves the installation, and with the installation. No timer expires them.

A project belongs to one installation and has 1–20 of its repositories; a repository is
in at most one project, and is held by its GitHub id, so a rename keeps the link. A
Proposal is a list of sections: a title, a number or none, rules and id-less paragraphs
and code blocks in their order, and records.

**Ids (R14.7).** A new rule gets `R<section>.<highest number in the section + 1>`. An edit
keeps the id, and a deleted rule stays, marked deleted. Every write, imports included,
is refused if it removes or repeats an id, restores a deleted rule, adds a number at or
below the section's highest, or removes or renumbers a section that holds rules. So no id
is ever reused, and gaps stay. Only a project without a version takes any ids and gaps.

**Versions (R14.9).** Each accepted write is one version: editor's id and login, time,
the ids added, changed and deleted, and `text`, whether anything else changed. A batch or
import names the version it was made from; if that is not the latest one it is
`409 PROPOSAL_VERSION_CONFLICT`. A refused write changes nothing and is
`422 PROPOSAL_INVALID` with every reason in `reasons`. Version lists come 100 at a time.
A version stores the hashes of its sections, and each section is stored once by its hash.

**Impact (R14.36).** When the project has two or more repositories and a batch adds,
changes or deletes a rule, the batch carries `impact`: a list of entries
`{rules, repos, change, reason}`, each naming one or more rule ids, one or more of the
project's repositories (by the names a preview shows, matched without case), whether
they must change and a reason. Together the entries answer every pair of such a rule and
a repository exactly once. A new rule is named by the id the preview shows. No impact is
needed, and one sent anyway is neither checked nor stored, when the batch changes no
rule, when the project has one repository or for the first version, an import included.
The Worker judges only the form and that every pair is answered, never whether a reason
is right.

- A preview answers `impact: {needed: false}`, or `{needed: true, rules, repos, given,
  missing, problems, complete}`: the batch's rule ids (new ones by the ids they will
  get), the project's repository names, the entries given with the repository names
  as the project writes them, the pairs still unanswered as groups
  `{rules, repos}`, and one line for each problem (a repeated pair, a rule the batch
  does not change, a repository outside the project, an empty reason, a malformed entry).
  Only the write refuses for the impact; bad edits are still refused in a preview.
- A write with a missing or repeated pair, a rule outside the batch, a repository not in
  the project at the moment of the write, an empty reason or a malformed entry is
  `422 PROPOSAL_INVALID` with every such reason in `reasons`, and stores nothing. A
  field `impact` that is not a list is `400 ARGUMENT_INVALID`.
- A complete impact is stored in one batch with the version, under its own key
  `pimp:<project>:<n>`, as `{repos, entries}`: `repos` holds each repository the
  entries name once, with its GitHub id and name, and the entries name repositories by
  that name. It is deleted with the installation, like the versions. `Version.impact`
  is `"recorded"` or `"not_needed"`; a version written before impacts have no such
  field and read as not recorded. The answer to the write is the version and
  `recorded`, the stored impact or `null`.
- `POST /projects/{id}/versions` with `version` (not together with `from`) answers
  `{version, impact: "recorded" | "not_needed" | "not_recorded", repos?, entries?,
  next?}`; the entries come one page at a time (about 48 KiB) and `next` is sent again
  as `cursor`. Reading needs the same access as reading the Proposal. The markdown
  export, a job's Proposal and the `nibfin-proposal-updated` payload carry no impact.

**Access (R14.6, R2.13).** Each call takes a user access token of the App, used for that
call only, whose user must reach the installation. Only repositories GitHub lists for
the user in the installation count, so public access does not.

| Call | Needs |
| --- | --- |
| List projects, read, list and compare versions | Explicit access to a project repository |
| Edit, import and each of its parts, rename | Write or higher on a project repository |
| Create a project, detach a repository | Admin of that repository |
| Attach a repository | Admin of it, and write on a repository the project has |

The refusals are `403 PROJECT_READ_DENIED`, `PROJECT_WRITE_DENIED` and
`REPO_ADMIN_REQUIRED`, and `403 PROJECT_ACCESS_UNREADABLE` when the user's repositories
were too many to read in full. `REPO_ADMIN_REQUIRED` covers two cases: a repository
GitHub lists for the user without admin rights, and one it does not list in the
installation, which the body also names in `unlisted`. Other errors:
`404 PROJECT_UNKNOWN` and `VERSION_UNKNOWN`,
`409 REPO_IN_PROJECT` and `PROJECT_LAST_REPO` (the last repository cannot be detached by
hand).

**Limits.** Each refusal names the one it hit.

| Limit | Value | Refusal |
| --- | --- | --- |
| Markdown export | 1 MiB of UTF-8 | `422 PROPOSAL_INVALID` |
| Sections; rules in a section | 100; 1,000 | `422 PROPOSAL_INVALID` |
| One title, rule, paragraph or code block | 16 KiB | `422 PROPOSAL_INVALID` |
| Edits in a batch | 1–100 | `422 PROPOSAL_INVALID` |
| Project name | one line of 1–100 characters | `422 PROJECT_NAME_INVALID` |
| Repositories of a project | 20 | `409 PROJECT_REPOS_LIMIT` |
| Projects of an installation | 100 | `409 PROJECTS_LIMIT` |
| One part of an import; parts of one import | 32 KiB of UTF-8; 64 | `422 IMPORT_PART_INVALID`; `400 ARGUMENT_INVALID` |

**Rows read (R2.15).** Listing projects reads only the installation's project records. Any
other call reads only one project's record and, of it, the versions it asks about or one
page of the version list. The impact of a version reads that version's record and its
impact key. A write also writes one more key, the impact, when one is needed. A part of
an import also reads the staging record, the last
part and the staged import every part; the first version of a project reads the staging
record, to delete it. A job's Proposal reads the job, one project record to see
whether there is any project, the repository's index entry, its project and that
project's latest version.

### Announcements (R14.11)

After each new version, from a batch or an import, the Worker sends every repository of
the project a `repository_dispatch` event of type `nibfin-proposal-updated`, addressed
to the repository's current name. A refused write sends nothing. The answer to the write
does not wait for the events, and a failure never undoes the version.

`client_payload` holds exactly these keys:

| Key | Value |
| --- | --- |
| `project` | `{"id": "<project id>", "name": "<project name>"}` |
| `version` | The new version's number |
| `previous` | `version - 1`; 0 for a project's first version |
| `added`, `changed`, `deleted` | The rule ids the version added, changed and deleted |
| `text` | Whether content without ids changed |
| `truncated` | Whether id lists were cut |

The payload stays within 48 KB. Longer id lists are cut from their ends, `deleted`
first, then `changed`, then `added`, and `truncated` is `true`; the diff of the two
versions has the full lists. The payload holds no Proposal text, but a workflow that
prints it shows the project's name and ids to whoever reads its run log, which in a
public repository is anyone.

Each GitHub call is retried as R4.37 says, so an event may arrive more than once, and
two events may arrive out of order: receivers go by `version`, and `previous` shows a
missed one. A failure is logged as `PROPOSAL_ANNOUNCE_FAILED` with the installation,
project, version, repository id (`all` when no token could be minted or listed) and
reason: GitHub's status, `budget`, `not_listed` for a repository the token does not
cover, or an error code. A finished run logs `PROPOSAL_ANNOUNCED` with the number of
events sent. Nothing resends a lost event.

A version may go unannounced to some or all repositories when a repository leaves the
installation before its removal is processed (GitHub may refuse the token), when the
Worker is evicted before the events are sent, or when the invocation's request budget is
spent. If the removal has taken the repository out of the project by the time the mint
fails, one more token is minted for the others.

**Request budget.** The caller of a write passes `requests`, a counter of the
subrequests its invocation has made so far. The access checks and the announcement count
on it. The announcement starts no attempt while it is above 46, which keeps it within the
Workers Free limit of 50. That cap does not cover the access checks, which take up to 28
requests with every retry, so a caller must call a write only while the counter is at
most 22, and keep requests it does not count out of that total. For the routes above the
counter starts at 1, the request that reached the installation's object.

### Proposal export format

An import accepts exactly this, and reports every error with its line number. Exporting
what was imported gives the same bytes.

````markdown
## About

A paragraph.

## 3. Sign-in

- R3.1 A user signs in with GitHub.
- R3.4 (deleted) A rule that was dropped.

```
code
```

<details>
<summary>Records</summary>

Why it is so.

</details>
````

- The file ends with one newline, holds no carriage return, and an empty Proposal is one
  newline. A blank line is empty.
- Sections are parted by one blank line. A heading is `## <number>. <title>`, or
  `## <title>` for a section without a number, which holds no rules and whose title may not
  start with digits and `. `.
- A rule is `- R<section>.<n> <text>` on one line, and a deleted one
  `- R<section>.<n> (deleted) <text>`. The text of a live rule may not start with
  `(deleted)`, nor with `（已刪除）`: a source that marks deleted rules so is converted to
  `(deleted)` first. Rules in a row have no blank line between them; all other blocks are
  parted by one.
- A code block's fence is at least three backticks and one longer than any run of
  backticks inside; its info follows the opening fence. An empty block has no line between
  the fences.
- A paragraph has no blank line, and none of its lines may start with `## ` or three
  backticks, look like a rule, or be a line of the records' tags.
- Records come last in their section, as above, and hold only paragraphs and code blocks.

## Users of an installation

Each user registers the repositories they use Nibfin in and owns their own hosts
(R5.29, R5.35, R5.56). A registration says "this user uses Nibfin in this repository".
`DELETE /repos` removes only the caller's, and `GET /repos` lists only the caller's
(R5.50). A repository's events are handled while anyone has registered it. A user's
hosts serve every repository that user registered in the installation, with two
exceptions (see "Registration codes"): a station limited to repositories serves only
those of its list, and the agent jobs and passes of a repository that such a list holds
run only on such stations.

`PUT /repos/{owner}/{repo}` needs no admin rights (R5.87). It checks, in this order, and
writes only when all of them pass:

1. The user token reaches the installation.
2. The user may write to the repository: `GET /repos/{owner}/{repo}` with the user token
   answers `push`, `maintain` or `admin`. Without any of them, or on a 404, it is
   `403 REPO_WRITE_REQUIRED`. When GitHub answers another `full_name`, as it does after
   redirecting a renamed or moved repository, it is `409 REPO_RENAMED`, whose message
   names the current name.
3. The App is installed on the repository through this installation
   (`GET /repos/{owner}/{repo}/installation`), else `409 REPO_NOT_IN_INSTALLATION`.

A GitHub failure there, a 403 included (GitHub also answers it for rate limits), is
`502 GITHUB_UNAVAILABLE` (`401 USER_TOKEN_INVALID` for a refused token), never a refusal
about write access. One request makes at most 24 GitHub requests, retries and followed
redirects included; a repository renamed between steps 2 and 3 can add at most 4. How
many repositories the installation covers does not matter.

`init` (see "Init") registers a user too, with the same checks.

`GET /installations` answers the installations of this App that the user reaches and has
a registration or a host in, with their names, so a client need not know the ids. The
entry reads `GET /user` and `GET /user/installations` and asks each listed
installation's object about that user only, in id order and at most 30; `complete` is
`false` when GitHub listed more.

## Init

The three `init` routes do for one repository what `gh nibfin init` does on GitHub and in
the Worker (R5.20); joining a station stays with `gh` (R5.97). All three take the user
token, so GitHub enforces the user's own rights on every write (R14.1). No plan is stored.

- **`discovery`.** All three routes take an optional `discovery` in their body (an empty
  body stays valid), see "Required status checks" below.
- **`plan`** reads what would change. `apply {hash}` plans again and, only when that plan
  has the hash of the one the user confirmed, writes the steps that change something;
  otherwise it is `409 PLAN_CHANGED` with the new `plan`, and nothing is written.
  `readback` plans once more: a step is confirmed when nothing is left to change, else
  the answer is `409 NOT_APPLIED` with the same fields.
- **Order.** The repository is read, then the installation must cover it
  (`409 APP_NOT_INSTALLED` with `install_url`; a non-admin is told to ask an admin), and
  the user must be able to write to it (`403 REPO_WRITE_REQUIRED`). Nothing is written
  before these checks.
- **Steps.** `register` records the user's registration. For the repository's admin only
  (R5.87): `label:<name>` for each of `request`, `scope`, `shaped`, `delivered`, `pause`
  and `pending` (a missing one is created, one of another case renamed); the settings,
  up-to-date and ruleset steps below; then either `old-workflows`, when the default branch has no
  old Nibfin workflow file, or `file:<path>`, `branch:nibfin-maint/remove-workflows`
  and `pr`: one commit on the default branch's head that deletes them, and one PR from
  it (R5.37). No other file is written.
- **Settings.** `setting:pull_request_creation_policy` (`collaborators_only`, R4.14),
  `setting:delete_branch_on_merge` (`false`) and `setting:merge_method` (rebase only,
  R5.67), written by one `PATCH` of all the settings fields, sent when any setting
  differs. One GitHub does not report counts as differing. `apply` answers
  `409 NOT_APPLIED`, naming each setting, when GitHub's answer to that write reports a
  setting off target, also one the plan's read had reported as holding. Who may create Issues has no API, so an admin's first note links
  the settings page where the user sets it (R4.15).
- **Up to date** (R5.68). "Require branches to be up to date before merging" is turned
  off wherever the default branch requires status checks:
  `up-to-date:ruleset:<id>` for each repository ruleset and
  `up-to-date:branch-protection` for classic protection, or the single step `up-to-date`
  when there is neither. Only that flag changes. An inherited ruleset that requires it
  is not written; a note names it and links to where it is turned off.
- **Ruleset** (R5.76). `ruleset:pull-request` (0 approvals), `ruleset:stale-approvals`,
  `ruleset:conversations`, `ruleset:status-checks`, `ruleset:force-push` and
  `ruleset:deletion`. A part counts as present when any active rule on the default
  branch provides it, inherited ones included. What is missing goes into the active
  repository ruleset with the lowest id that applies to the branch, keeping the rest of
  it, or else into a new ruleset "Nibfin protected default branch". Allowed merge methods
  are not restricted. Status checks already required stay. A ruleset GitHub does not
  return in full is not written back (`REPO_UNREADABLE`). A private repository on a plan without
  rulesets gets the single step `ruleset:unavailable` and a note, and neither a ruleset
  nor branch protection is written (R5.78).
- **Required status checks** (R3.58, R5.76, R5.77). Only when
  `.nibfin/settings.json` on the default branch sets `"waitForCi": true`; otherwise
  none is added and `ruleset:status-checks` says so. A file that cannot be parsed, or
  only the old root `.nibfin.json`, counts as not waiting, with a note. The checks are
  the job names of the latest pull request run of each active workflow that runs on
  every pull request into the default branch (no `paths`, `paths-ignore`,
  `branches-ignore`, `branches` without it, or `types` without `synchronize`;
  `nibfin-*` files are skipped), required with their app and without up to date. A
  pull request workflow that gives none gets a note. With no CI job found, none is
  added, and the step, the read-back and a note ask the user to set one.
- **`discovery`.** One request reads at most 5 workflow files. With more left it answers
  `partial`, like a request out of subrequests. While the repository waits for CI every
  answer, `partial` ones included, has `discovery`: an opaque cursor of what was found
  so far, at most 12288 characters. Pass it back unchanged and the next request
  continues; given the complete one, no workflow file is read again. It is ignored when
  it cannot be read or the default branch has a new commit, and entries of workflows no
  longer listed are dropped. The caller holds it: nothing about the search is stored
  (R2.12). Changing it can only change the check names the plan proposes, which are part
  of the hash the user confirms.
- **Permissions.** Changing a setting, up to date or the ruleset needs the installation to have
  accepted the App's Administration write permission (R5.106), and deleting workflow
  files its Workflows write permission; else `403 SCOPE_MISSING` with the
  installation's settings page, before any write. Finding CI jobs reads Actions and
  Checks; GitHub refusing them is `WORKFLOWS_UNREADABLE`.
- **Read-back fields.** Every answer has `visibility`. An admin's also has `labels`,
  `pullRequestCreation`, `deleteBranchOnMerge`, `mergeMethods`,
  `ruleset: {available, name, url, rules, requiredChecks}` (only `available: false`
  on a plan without rulesets), `upToDate: [{source, name, strict}]` (inherited
  rulesets that require it included) and `manual: {url, instruction}`.
- **Hash.** SHA-256 over the repository, the installation, the user, whether they are
  admin and what each step makes true; for the status checks, the CI jobs `init` would
  require, so ones someone else requires meanwhile do not count. The ruleset `init`
  completes counts as one up-to-date source from before its checks are added. A step
  that was finished meanwhile leaves the hash unchanged; another set of files, another
  CI job or another right does not.
- **Codes.** `APP_NOT_INSTALLED`, `REPO_WRITE_REQUIRED`, `REPO_UNREADABLE` (repository,
  file, branch and PR reads, and a ruleset not returned in full), `GITHUB_API_FAILED`
  (labels, settings, rulesets and branch protection), `WORKFLOWS_UNREADABLE` (listing,
  reading or parsing workflows, their runs and jobs, and a cursor that would be too
  long), `REPO_WRITE_FAILED` (tree,
  commit, branch and PR writes), `SCOPE_MISSING`, `PLAN_CHANGED`, `NOT_APPLIED` (also from `apply`, when a settings write did not take) and
  `BODY_INVALID` (`apply` without a hash, or a body that is not a small JSON object), besides the credential codes above. A label,
  branch, ruleset or PR is read again before its creation is sent again (R4.38).

**Subrequests.** A Workers Free invocation may make 50. The entry tells the object how
many it has made in the `Nibfin-Subrequests-Used` header, which it always sets itself;
without a usable value nothing runs. Every GitHub attempt, retries and followed redirects
included, adds one, and none starts that would not fit. `plan` and `readback` then answer
`{state: "partial"}` with what they read and no hash (and the `discovery` to pass back); `apply` answers `partial` with the
steps done, and the same call with the same hash continues. Every answer repeats the
count in that header. A registration made by `apply` starts the offline limit read only
when its 24 requests still fit after the writes; otherwise the installation's next event
reads the repository. An `init` request sends no usage count (see "Usage counts").

## Tokens

`POST /jobs/{id}/token` mints a token for the job's repository plus every repository
the host's user registered in this installation that it covers, so Core can open
Issues and read and write `Blocked by` across them (R3.4, R3.5, R4.29, R4.33). A job
runs on a host of its first Assignee, so these are the Assignee's; for a job without
one, those of the user who runs it (R5.59). No
other repository is in it: not one that is installed but unregistered, nor one that only
another user registered, nor one of another installation or owner. The job's own
repository is always in it, also after
it was unregistered while the job waited. The permissions are the App's.

The Worker reads the job repository's installation with the App JWT; one that is not the
installation in the request's path is `409 APP_NOT_INSTALLED`. It then mints a token of
the whole installation that it uses only to list the installation's repositories
(`GET /installation/repositories`, 100 a page) and never answers, stores or logs,
matches the listed `full_name`s against the user's registrations without case, and mints
the answered token with those names. A registered name the listing no longer shows
(renamed, deleted or removed from the installation) is left out. At most 5 listing
pages (500 repositories) are read, and a token holds at most 500 repositories (the
job's and the first 499 others by name), so one request stays within the Workers Free
limit of 50 subrequests even with every retry. When either bound cuts something off,
the token is still minted and `TOKEN_REPOS_LIMITED {id, repo, installed, checked,
kept}` is logged; every mint logs `TOKEN_MINTED {id, repo, repos, bot}` with counts
only. Any failed call answers `502 GITHUB_UNAVAILABLE` (`500 APP_AUTH_REJECTED` for a
refused JWT) and no token. Nothing is cached: each mint reads the current
registrations, and a token already handed out keeps its repositories until it
expires (an hour at most).

A host registered with a code that names no repository gets a token only for a
verification stage running on it;
for any other id the answer is `403 HOST_NOT_ALLOWED`. Such a job runs no Core and no
agent: the host fetches the commit and writes one commit status. Its token is therefore
narrowed to the job's repository with `contents: read` and `statuses: write`, and the
Worker lists no repositories for it.

A station limited to repositories gets tokens for the jobs running on it whose repository
it serves, minted by GitHub's repository ids, so that neither a rename nor a reused name
widens them. A verification stage gets the narrowed token above. Any other job gets one
for its repository and each other repository of the station's list that the code's
creator has registered under its current name, and nothing else of the creator's. A job
whose repository it does not serve is `403 REPO_NOT_SERVED`, checked again after GitHub
answered. A step that needs a repository outside the list fails with that code.

`bot` is the App's bot account `<app_slug>[bot]` and its GitHub user id, which the
hosts and Core write as and use to recognise Nibfin's own comments (R4.34, R4.60).
The Worker takes the slug from the installation it reads before minting, looks the
bot up once and keeps it until the installation reports a different slug.

Every failure answers `{code, message}` with its status, and every log line is
`{code, ...}` JSON without bodies, tokens, keys or secrets. Codes:

| Status | Code | When |
| --- | --- | --- |
| 400 | `BODY_INVALID`, `JOB_INVALID`, `HOST_NAME_INVALID`, `REPO_INVALID`, `QUERY_INVALID` | A malformed request |
| 401 | `HOST_CODE_INVALID` | A registration code that is unknown, spent or expired |
| 400 | `WEBHOOK_PAYLOAD_INVALID`, `STAGE_INPUT_INVALID` | A payload that is not JSON, or misses a field its event always has, or has it of the wrong type (any other field of the wrong type is ignored) |
| 401 | `WEBHOOK_SIGNATURE_INVALID` | A missing or wrong signature; nothing is queued |
| 401 | `HOST_KEY_INVALID`, `USER_TOKEN_MISSING`, `USER_TOKEN_REQUIRED`, `USER_TOKEN_INVALID` | A credential that is missing, of the wrong kind or refused |
| 403 | `NOT_IN_INSTALLATION`, `ORG_MEMBERSHIP_UNREADABLE` | The token's user does not reach the installation, or the App may not read the membership |
| 403 | `NOT_ADMIN` | Creating a code, or revoking another user's host, without being the admin |
| 403 | `NOT_APP_OWNER` | Reading the usage counts without owning the App |
| 403 | `REPO_WRITE_REQUIRED` | Registering a repository the user may not write to or cannot see |
| 403 | `REPO_NOT_SERVED` | A station limited to repositories asked to wake a repository outside its list, or for the token or Proposal of a job whose repository it does not serve |
| 403 | `HOST_NOT_ALLOWED` | A host registered with a code on an endpoint its key does not reach, or asking a token for anything but a verification stage running on it |
| 403 | `JOB_NOT_YOURS` | The job is unknown, not started, or runs on another host |
| 404 | `REPO_NOT_REGISTERED`, `NOT_FOUND` | A repository that is not registered; for `POST /hosts/codes`, one the creator has not registered |
| 404 | `INSTALLATION_UNKNOWN` | The App has no such installation |
| 404 | `HOST_NOT_FOUND` | The host to revoke is not registered |
| 409 | `HOST_NAME_TAKEN` | A registration by code with a name the code's creator already uses |
| 409 | `APP_NOT_INSTALLED` | The App is not installed on the job's repository through this installation |
| 409 | `REPO_NOT_IN_INSTALLATION` | Registering, or naming in a code, a repository this installation does not cover |
| 409 | `REPO_RENAMED` | Registering a repository by a name GitHub redirects |
| 426 | `UPGRADE_REQUIRED` | `/hosts/connect` without a WebSocket upgrade |
| 500 | `WORKER_CONFIG_MISSING`, `WORKER_CONFIG_INVALID`, `APP_KEY_INVALID`, `APP_AUTH_REJECTED`, `WORKER_FAILED` | The Worker's own setup |
| 400 | `NOT_A_FILE`, `NOT_A_DIRECTORY`, `QUERY_INVALID` | An MCP read tool was given the wrong kind of path, or GitHub did not accept a search |
| 404 | `NOT_FOUND` | An MCP read tool: no such repository, path or ref for the user |
| 413 | `FILE_TOO_LARGE` | `repo_read` on a file over 1 MB |
| 415 | `BINARY_FILE` | `repo_read` on a file that is not UTF-8 text |
| 503 | `GUIDE_NOT_BUNDLED` | `scope_guide` on a bundle without the guide texts |
| 502 | `GITHUB_UNAVAILABLE` | GitHub failed after 3 retries (R4.37) |
| 503 | `CLOUDFLARE_QUOTA_EXCEEDED` | A Cloudflare daily limit is used up (see "Cloudflare quota") |
| 503 | `INSTALLATION_NO_ANSWER` | The installation's object gave no answer within 45 s (see "Cloudflare quota") |

Ignored deliveries answer `200` with `EVENT_IGNORED`, `REPO_UNKNOWN`,
`REPO_NOT_REGISTERED`, `WAKE_SKIPPED`, `WAKE_NO_ISSUE` or `ASSIGNEE_NOT_SERVED`. The
usage counts log `USAGE_COUNT_FAILED`, `USAGE_DAY_DROPPED` and `USAGE_DAY_EXPIRED`.

## Rows read

A request reads only what the installation's live work needs, and nothing of another
installation (R2.15). These are the most rows of Durable Object storage a request or event
reads, its background reads included, in these variables:

- `J`: the installation's queued and running jobs;
- `C`: the hosts with an attached socket;
- `G`: the registrations of the jobs' repositories;
- `K`: the chunks holding the job records of the last 24 hours (up to 64 records of one
  UTC day a chunk), and 1 for the chunk that starts before that window;
- `L`: only what the answer lists or is built from, as named for each row;
- `E`: the command records that expired since the last command request or revoke, each
  read once, as its time entry, when it is removed;
- `W`: the repositories with a kept limit of a workflow stage.

`Q = 3J + 2C + 2G + 40` is what an event that moves the queue on may read. The constant
covers the single keys and the 4 due repositories a round takes from the due index.
An event that checks the stage limits ("Stage limits") also reads `W` rows, and for each
entry whose time has come its repository's registrations. Stations limited to
repositories add 1 row each to an event that moves the queue on or answers `/status`; a
delivery adds the registrations of its repository, and a job taken back adds the record
of its old host.

| Request or event | Most rows read |
| --- | --- |
| `POST /webhook` (every handled event), `POST /jobs`, `hosts/connect`, a socket's close or error, an invalid message, `POST /hosts`, `PUT` and `DELETE /repos` | `Q`; 1 more (the newest chunk) when the event ends jobs with a record, such as a default-branch push that stops verification stages |
| `done` | `Q + 1`: the newest chunk, which the job's record is added to |
| `hello` | `Q + L`: the host's stop notices |
| `DELETE /hosts/self`, `DELETE /hosts/{user_id}/{name}` | `Q + L + E + 1`: `L` is the host's stop notices and 2 for each of its pending commands, 1 for the marker of indexed commands |
| `POST /hosts/{user_id}/{name}/commands` | `Q + E + 2`: the marker and the host |
| `GET /commands/{id}` | `E + 2 + L`: the marker and the record; `L` is 2 for each pending command of the host, and counts only for a command whose pickup must be judged |
| `POST /hosts/commands/{id}/done` | `E + 4 + L`: the host's key and record, the marker and the command; `L` is 2 for each pending command of the host |
| `POST /hosts/commands/{id}/started` | `E + 4`: the host's key and record, the marker and the command |
| `installation_repositories` `removed` | `Q + L`: the registrations of the removed repositories, 1 for each of them for its project, that project, and its staged import's record when it loses its last repository before a version |
| `installation` `deleted` | 0 |
| `POST /jobs/{id}/token` | `Q + L`: the job user's registrations, which the token covers |
| `GET /jobs/{id}/proposal` | `L`: the job, and what "Projects and Proposals" lists for it |
| `GET /status` | `Q + K + 8 + L`: the hosts listed, and 2 for each diagnostic of the admin's or 1 of a member's; 8 entries looked at to remove old records. The same for a host key and a user token |
| `GET /live` | `Q + L`: the Owner's hosts, which it counts |
| `GET /hosts` | `C + L`: the hosts listed |
| `GET /repos` | `L`: the caller's registrations |
| `POST /repos` | `L`: the caller's registrations; and the installation's projects, each asked repository's project version and its sections |
| the `init` routes | `L`: the caller's registration of the repository and hosts; `Q + L` when `apply` registers (measured for `plan` and `apply` in `rows.test.ts`) |
| `GET /installations` | in each installation the caller reaches, `L`: the caller's registrations and hosts |
| `GET /mine` for `stations` and the MCP views | in each installation asked, `L`: the caller's registrations and hosts; for its admin, every registration of it and the caller's hosts |
| `POST /hosts/codes` | 16, the codes it looks at to remove expired ones; with `repos`, also twice the creator's registration of each named repository and once all its registrations |

**Usage counts** add to these:

- every request of an installation but `init`'s: 1 row, `meta:counted`, once for each instance;
- the first request after a day with jobs: 1 row to find that day, and its chunks of job
  records, for each day not yet counted; a day that cannot be sent reads its chunks again
  on each later request until it is sent or given up;
- `installation` `deleted`: the same for each day not yet counted, today included;
- the `usage` object, for each count: 2 rows (the count and the total) and the expiry
  marker, plus the rows of a day that expires;
- `GET /usage`: the totals and counts of its range, and no installation's rows.

A read of a repository's setting that finds or clears a problem also reads that
repository's registrations, to keep the diagnostics.

Records older than 24 hours (once their day is counted), expired codes, hosts without a socket, repositories without
jobs and other installations add nothing, unless the answer lists them. Within one
instance of an installation's object a key, or a whole kind of keys, is read from storage
once and then answered from memory, records excepted (`storage-cache.ts`); the ceilings
are those of an instance that has read nothing yet.

The count is 1 row for each `get`, also of a missing key, and 1 for each entry a `list`
answers, as `rows.test.ts` counts them. Cloudflare documents that these calls are billed as
rows read, but not how many rows each is, so how this maps to its bill is not verified.

## MCP

The Worker is a remote MCP server at `/mcp` (Streamable HTTP, protocol 2025-11-25,
2025-06-18 or 2025-03-26) and the OAuth authorization server of its clients (R14.1,
R14.2). Its tools are listed under "Tools" below. Each POST holds one JSON-RPC message, of at
most 64 KiB of characters (3 MiB more for `import_proposal`), and is answered as JSON;
there is no session, and `GET` and `DELETE` are `405`. An `Origin` other than the
Worker's is `403`.

| Method and path | Answer |
| --- | --- |
| `POST /mcp` | MCP, with `Authorization: Bearer` and the Worker's access token or a user access token of the Nibfin App (`ghu_…`); without the header, only what "Without a sign-in" below lists; else `401` with the metadata address in `WWW-Authenticate` |
| `GET /.well-known/oauth-protected-resource[/mcp]` | protected resource metadata (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | authorization server metadata (RFC 8414) |
| `POST /oauth/register` | dynamic client registration (RFC 7591); nothing is stored |
| `GET /oauth/authorize` | the consent page |
| `POST /oauth/authorize` | the user's consent; redirects to GitHub |
| `GET /oauth/callback` | GitHub's answer; redirects to the client with a code |
| `POST /oauth/token` | `authorization_code` or `refresh_token` |
| `POST /oauth/revoke` | sign-out (RFC 7009) |

Every URL is made from the origin the request came to, so each deployment answers with
its own.

**One user only.** On a deployment with `NIBFIN_ONLY_USER` (the preview Worker), another
user's sign-in ends at the client with `error=access_denied` and stores no grant;
`/oauth/token` answers their code or refresh token `400 invalid_grant` and
`/oauth/revoke` answers their token `200 {}`, neither asking an object; and `/mcp`
answers their access token or user access token `401` with `error="invalid_token"`,
before any tool runs.

**`initialize`.** The answer carries `instructions` (`mcp-instructions.ts`), a fixed text of
at most 2,000 characters that ships with the Worker and is the same with and without a
sign-in. It applies only when the user wants to install, set up or start using Nibfin, and
gives the setup order, what a station needs and what needs the Claude Code plugin, and says
that a Proposal is optional before the first Issue. Some
clients do not pass it to the model, so the replies of `setup` and `next_steps` lead a user
through the setup on their own.

**Without a sign-in (R14.32).** A request with no `Authorization` header can use
`initialize`, `ping`, `tools/list` (the same list as a signed-in user's), `resources/list`,
`resources/templates/list`, `resources/read` (only the public in-chat view) and `tools/call`
of `docs_search` and `docs_read`; a message with no `id` or no `method`, such as
`notifications/initialized`, is `202` and runs nothing. An unsupported method is answered
JSON-RPC `-32601`, with or without a sign-in. Every other tool call, unknown tool names
included, is HTTP `401` with `WWW-Authenticate: Bearer resource_metadata="…"`, decided
before anything runs, so that a client asks the user to sign in at the first call that needs
an account. A request with the header is never treated as without one: an invalid or
expired Bearer is `401` with `error="invalid_token"` for every method, and a header that is
not a Bearer token is a plain `401`. The body of a `401` names `invalid_token` only when a
Bearer token was sent.

**User access tokens (R14.27).** `/mcp` also accepts a user access token of the Nibfin App
itself, the kind `gh nibfin` gets by device flow (R5.104), directly as the Bearer. The
Worker first asks GitHub to check it (`POST /applications/{client_id}/token`, Basic auth
with the App's client id and `NIBFIN_APP_CLIENT_SECRET`, one more subrequest), which
fails for a token of another App, and takes the user's id and login from the answer. The
tools then act with that token, as for a signed-in user. It is used for that request only:
nothing is stored, no grant is made and no refresh or sign-out happens. A token the check
or a tool refuses, or an expired one, is `401`; a check GitHub cannot answer is
`502 GITHUB_UNAVAILABLE`, and one that refuses the App's credentials
`500 APP_AUTH_REJECTED`. This is how nibfin-e2e calls the staging Worker.

**In-chat view.** The Worker holds no front end (R9.37): gh-nibfin publishes the Dashboard as
one HTML file, and the Worker forwards it as the resource `ui://nibfin/dashboard`
(`text/html;profile=mcp-app`). `initialize` declares `resources` (no `subscribe`, no
`listChanged`); `resources/list` lists the resource when `NIBFIN_MCP_APP_URL` is set,
`resources/templates/list` is empty, and `resources/read` of that `uri` fetches the file with
an anonymous `GET` (one subrequest) through Cloudflare's cache, which keeps a success for
5 minutes and never a failure; nothing is stored and no timer runs. The read declares
`_meta.ui.csp` with no connect or resource domains. The file declares its contract version in
`<meta name="nibfin-mcp-app-contract" content="N">`, and it is served only when `N` equals
`mcpAppContract` in `mcp-app.ts`, which must equal `contractVersion` in gh-nibfin's
`dashboard/src/mcp-app/contract.ts`. Raise it whenever a name, argument or result field of
a tool the view calls changes in a way an older view or Worker would misread. Otherwise
`resources/read` answers `-32002` with `data.code`: `MCP_APP_NOT_CONFIGURED`,
`MCP_APP_UNAVAILABLE` (a failed fetch or a status other than 200),
`MCP_APP_CONTRACT_MISSING` or `MCP_APP_CONTRACT_MISMATCH` (the message names both versions).
`tools/list` links `view_person`, `view_repo`, `view_hosts` and `view_delivered` to it with
`_meta.ui.resourceUri` only while the file can be served; otherwise no tool carries a link.
Contract 2 covers the arguments and result fields of `view_delivered`.
The file may also carry the cards' string table in its `<head>` as
`<script type="application/json" id="nibfin-mcp-app-strings">`: one JSON object from
dotted keys to English text. `readMcpApp` reads it from the same fetch (`mcp-card-text.ts`),
only after the contract check passed. The tool `card_text` (`mcp-card-text-tool.ts`)
answers it as `strings`; no tool or argument description lists a key or text of it
(R14.35). While the file can be served and the table is usable, the descriptions of
`view_person`, `view_repo`, `view_hosts` and `view_delivered` end with the same short
note: the tool opens a card; when the user does not write in English, get the text with
`card_text`, once in a conversation, and pass the translation as `labels`; leave `labels`
out for English. The description of `card_text` asks for a translation into the language
the user writes in, of these texts only, with each `{…}` placeholder kept and data such as
titles, repository names, users or comments never translated. The table is bounded: at
most 64 KB, 1,000 entries, keys of ASCII letters, digits, `.`, `_` and `-` (at most 100),
and values of 1 to 4,000 characters that may span lines (tab, line feed and carriage
return allowed, other control characters not). One entry outside these bounds, a missing,
empty, oversized or invalid table, or a refused file leaves the table unusable: the four
tools have no note, and `card_text` is still listed and answers an empty `strings` with a
`message` that says to leave `labels` out, not an error. `tools/list` never fails because
of the file. Each `card_text` call makes one anonymous read of it through the same
5-minute cache, calls no GitHub API and stores nothing. Contract 2 is unchanged because
the view does not call `card_text` or send `labels` on its own calls.
The tools answer text and JSON either way (R14.16).

**Docs.** `docs_search` and `docs_read` answer questions about using Nibfin from the public
docs site (R14.24); neither needs a sign-in. Their source is the site's text version,
`llms-full.txt` (R9.77), at
`NIBFIN_DOCS_URL`: each page starts with a `<!-- page: URL -->` line and each section
heading ends in ` {#anchor}`. Each call reads it with one anonymous `GET` (one subrequest)
through Cloudflare's cache, which keeps a success for 5 minutes and never a failure; the
Worker stores nothing and no timer runs. A file over 320 KiB is refused: indexing and
searching a larger one would not fit the about 10 ms of CPU a Workers Free request may
take, so raising the cap needs a new measurement. While the isolate lives it keeps the
search index of the latest text and reuses it only for identical text. The first docs
search in a new isolate, which also compiles the code, may run over the CPU limit; if
Cloudflare ends that request (error 1102), only that call fails and calling again answers.

Matching is plain text, with no AI model, embedding or vector store (R1.16). A query is
split at blanks and ASCII punctuation other than `-` and `_`, ignoring case; its first 10
words of two characters or more count. A section scores its hits (at most 10 a word) and 5
more for each word in its page title or heading; a word is followed through its first
2,000 hits. The best 8 sections are answered. A query of over 256 characters or without
such a word is an invalid argument. Code fences are not read for headings.

Both refuse with `DOCS_UNAVAILABLE` and the reason when the setting is missing or invalid,
the fetch fails or answers a status other than 200, or the file is too large or holds no
page. `docs_read` also answers `DOCS_PAGE_NOT_FOUND` for a page the file does not hold and
`INVALID_ARGUMENT` for a `start_line` past its end. Every other tool works without the
setting.

**Next steps.** `next_steps` (`mcp-next-tool.ts`, with `mcp-next-usage.ts` and
`mcp-next-cursor.ts`) reads what the user should do next (R14.33, R14.3) and writes
nothing (R2.12): live reads with the user's token, no AI, nothing stored. For each target,
the repositories asked for or all that the user registered, it checks the App installed on
the owner (`rank` 1; an account that has none gets the install link once), the
installation covering the repository (2, or 8 for one GitHub does not find), the
repository having been through `init` (3), an online station of the user's (4), a
`pending` Issue assigned to the user that waits for them (5), a manual Issue that can be
done now (6), a Proposal (7; it comes after the two because a product spec may be kept
outside Nibfin, so it can be skipped), and the usage signals of the last 7 days: the same stage and role retried
on at least 3 Issues (9), retry tokens at least 30% of all tokens (10), one stage holding at
least 60% of the tokens (11). The smaller the rank, the more important the action: a
repository GitHub does not find comes after every Issue that waits for the user and every
manual Issue ready now, and before the usage signals. With nothing
registered anywhere it names `start` (rank 1), whose draft is the next setup step in the
order of `setup`: the install link when the user reaches no installation; else `init` in
this chat, preferring the user's own installation, then the lowest id, among those with
nothing to accept; else the page where the first of them accepts what waits. An App read
that failed is an `unchecked` entry of check `start`, with no action. The `init` action
says to run `init` in this chat. Each action has a reason and a draft built
with `user-steps.ts`. Of the stage-and-role pairs retried on at least 3 Issues, the one
with the most retries over the 7 days is named, the earlier stage in pipeline order when
equal, with that number of retries and 3 of its own Issues; the action for retry tokens
says how many retries there were in all. At most 3 actions are kept, those of the best
rank, earlier targets first among equals; a check that could not enter the answer any more
is not read and is not reported as unchecked. Every answer has `more_may_exist`: true when
more than 3 actions were found in that part, or a check of it was not made because it could
not enter the answer. `message` then says, unless it is one of the two "nothing to do"
texts below, that only the 3 most important are named and more may exist: of the whole
check when one call, without a `cursor`, answered it (no `next_cursor`), and otherwise of
that part only, not of the whole check, the last part included. No number is given, since
what was not read is not known. A check that would not have been made anyway (an account or station already checked, no repository whose
manual Issues are to be read) does not count. A client that merges parts says that more may
exist when any part has it true or when merging left out an action. It does not change
`complete` or `nothing_to_do`.

The text of a `pending` action follows the Issue's repair state. For `choose` it says that
the Issue waits for your answer, and its draft asks for help answering it. For `act` it
says only that the Issue stopped and needs you, since the step differs from stop to stop;
its draft asks why it stopped and what to do next, which `exclusion` answers in `next`.

Manual Issues (`mcp-next-manual.ts`) are those of `view_person`'s `manualIssues` with
`ready: true`: no open blocker, `pending` or `pause` (see "Views"). They count in the
targets that the installation covers and the user registered, under their current names, so
a target without `init` gets that action and is not searched. They are read once for the
whole answer, in one search, after every target and usage read is finished, and only when
the action could still enter the last part's answer. At most one `manual` action is given:
it names the ready Issue that the most open Issues wait for (then by repository and number),
how many wait and how many other ready ones there are, and its draft asks Claude to guide
the user through it, without any secret pasted into the conversation. No title or body of
an Issue is in the answer. A failed read of the user or the Issues is an `unchecked` entry
`manual`; so is a cut read (`ISSUES_TRUNCATED`), whose action, when it found a ready Issue,
says that more may exist, and a target whose registrations were not read.

The list of the repositories an installation covers holds current names only. So when the
list, read in full, does not hold a target and the `cover` action could still enter the
answer, the target's name is read from GitHub (`GET /repos/{owner}/{repo}`, which follows
the redirect of a renamed repository). When GitHub answers another `full_name`, the
repository is checked under that name, starting with the installation of its owner, and
nothing in the answer names the old one. Within one call it is checked once, also when
both names, or two old ones, are asked for or registered; a later part may check it again,
and a cursor holds the current name of a target whose check did not fit. When GitHub
answers the same name, the repository is told as not covered (`cover`). When GitHub does
not find it (404), the action is `missing` instead: a 404 does not separate a deleted
repository from a private one that is outside the installation or not open to the user, so
the text names these cases and asks to add it only if it still exists and should be
covered. Both stay in `unreadable`. When the name
cannot be read, the repository goes to `unchecked` under the name asked for, with no
`cover` action. No name is read for an owner without a reachable installation. A project
counts for a repository when it holds the repository's id or name, so one that stored the
old name still gives it its Proposal.

Every reached installation is asked for the user's own registrations (`GET /mine`), up to
14 and the targets' owners first, so that "no station anywhere" and "nothing registered" are
told only when every installation's answer was read and the installation list is not cut. A
cut list, an installation whose registrations were not read, or any other failed or cut
read never leads to "set up a first station", "start a project", `init` for a repository
of an unread installation, an install link for an unlisted account, or "nothing to do"; it
goes to `unchecked` with the code of the failure. A repository the user cannot reach is
told only as `unreadable`.

A request has at most 50 subrequests, and a read that does not fit is not made. The call
then returns one `next_cursor` (base64url JSON, at most 26 KB, checked field by field):
`remaining`, the targets still to check; `manual`, the checked repositories whose manual
Issues are still to be read (the two lists hold at most 100 names together, and a cursor
without either is invalid); the usage read under way (its position and fixed-size tallies,
so a threshold is judged on the whole 7 days, never on a part); and `clean`, whether
everything before was clean. A cursor with no target left is answered without asking the
installations again. The client calls again with `cursor: next_cursor` until none is
returned, keeps the 3 actions of the lowest `rank` (earlier parts first among equals) and
says there is nothing to do only when the last part answers `nothing_to_do: true`, which
the Worker sets only when no part found an action, an `unreadable` repository or an
`unchecked` read. That answer's `message` says that the checks found nothing to do now
and that running and queued jobs were not checked: the tool does not read the job queue,
so the message points to `view_repo` and `view_hosts`, which show those jobs.

**Token usage.** `usage_summary` and `issue_usage` show the token counts Core records on
each Issue (R6.36, R14.25). The source is the usage comment the App's bot wrote, the oldest
such one of an Issue, which is the one Core updates; its hidden record is read with
`usage-record.ts`, as Core reads it. Everything is read live with the signed-in user's
token, so only repositories the user can see where the App is installed; the bot's name
comes from `GET /app` (App JWT) and its id from `GET /users/<slug>[bot]` (the user's
token). The Worker stores nothing and no timer runs (R2.12, R1.15).

A summary of a repository lists the Issues updated since the period's start by GraphQL, in creation order,
with each comment's author and times but no body. It then reads, ten a call, only Nibfin's
comments of Issues where one of them was updated in the period, oldest first until the
usage comment, and other authors' comments updated in the period, to count those that carry
the marker. An Issue counts when its usage comment was last updated in the period; its
numbers are its running totals, so one that ran again after the period counts in the later
one.

One request lists at most 4 pages of 50 Issues and starts no further read of bodies after
256 KiB of them, which keeps a warm request within the about 10 ms of CPU of Workers Free
(a first request in a new isolate may run over, and only that call fails), and it starts a
GitHub call only while the call and its retries fit the 50 subrequests. A part that stops
there answers `complete: false`, `covered` (every Issue created up to that time was
handled) and `next_cursor`, which holds the period and the place and is sent back with the
same `repo`; the Worker keeps none of it. The client adds the parts: counts and rows add
up, and the top lists merge. `issue_usage` does the same across the pages of one Issue's
comments. A bad cursor is `CURSOR_INVALID`; a period over 7 days, or `since` not before
`until`, is `INVALID_ARGUMENT`; an unknown or invisible repository or Issue (a pull request
included) is `NOT_FOUND`.

With `project` (and `org?`, the account it is looked up in), `usage_summary` reads every
repository of the project that the user can see where the App is installed, so the client
adds nothing. The limits above hold for one request as a whole, not for each repository,
and the App's bot is read once a request. A request continues the repository it was in,
then takes the others by id. A part that is not the last holds no tables: `complete:
false`, `progress` (`repos.finished` and `repos.total`, `issues_counted`, `tokens`),
`unread` so far and `next_cursor`. The cursor (at most 24 KB, checked field by field, with
a checksum) carries the sums: rows per stage and role, one line per repository, the
Issues of the top lists with their titles, the `skipped` counts with at most 10 URLs a
reason and the repositories whose read failed. The client only sends it back with
`cursor`; `project` and `org` may be left out, and another project, account or cursor is
`CURSOR_INVALID`, another period `INVALID_ARGUMENT`.

The last part has the tables over the whole project, `repos` with each repository read,
one without usage with zeros and a `null` share, and `complete: true` only when `unread` is
empty; skipped comments do not affect it. Ties in the top lists go by Issue number, then
repository. `unread` names each repository not fully read: `NOT_FOUND` or
`GITHUB_UNAVAILABLE` (after the latter the request starts no further repository),
`REPO_NOT_LISTED` when the user's list of the App's repositories does not hold it, which
does not tell whether the App or the user's access is missing, `LISTING_CAPPED` when that
list was cut, `LEFT_PROJECT` when it left the project while being read, and
`CURSOR_CAPPED` for every repository not finished when the sums no longer fit a cursor.
What was counted of such a repository stays in the sums. An unknown project is
`PROJECT_UNKNOWN`. Giving both `repo` and `project`, or neither without a cursor, is
`INVALID_ARGUMENT`, as is an `org` that is not the owner of `repo`.

A comment marked as usage by another author, and a record that cannot be read, are not
counted and are reported in `skipped` with up to 10 URLs each. Answers hold token counts
only, never money, and say that per-model counts, subscription quota left and pauses inside
a Job are not available. Both tool descriptions ask the model to suggest only existing
settings and documented practice (per-stage models in `.nibfin/settings.json`, a station's
`NIBFIN_MODEL`, a role skill's `extend` file (R7.6), the docs site's page on saving tokens)
and to say that changing them is the user's step. When the same kind of fix repeats over
several Issues and retries are high, they ask it to suggest writing the project's own
convention or lesson into the user's `extend` file or Proposal, and to say that this is the
user's project setting, changed through the maintenance route, and that Nibfin does not
write lessons back into a Proposal or skill by itself (R14.26). They also tell the model the
route (R14.34): a change to `.nibfin/settings.json` or an `extend` file is made in the
user's own Claude Code with the Nibfin MCP plugin installed, with a sentence to say as
written, and goes out as a maintenance pull request the user reviews and merges. A Proposal
kept in Nibfin is not a protected path and stays an edit made in the chat. The text comes
from `user-steps.ts` (`claudeCodeStep`, `userOnlyStep`, `initStep`, `serveStationStep`,
`firstStationSteps`), which words the steps the replies name: a Claude Code step, which
also says where to add the plugin if it is not installed, a step in this chat, and a step
only the user can take, given as a link or a terminal command. It also holds the advice on
the Proposal that `initialize`, `setup` and `next_steps` give: a project can start without
one, which can be written later; writing it first is recommended for longer development or
when many Issues are planned at once; a spec kept elsewhere makes it unnecessary. The
first-station steps
start with what a station needs, include `podman machine init` after the Podman
installation, for Windows and macOS only, and end with `gh nibfin init` only for a user
who has no repository registered in that installation. `user-steps.ts` also holds the
reminder to let only collaborators open Issues. It never offers a
template repository and never asks Claude Code to run `gh` or `gh nibfin`.

**Setup steps.** `setup` (`mcp-setup.ts`, read-only) names the first step not known to be
done, in this order: `install` (the App on the account), `permissions` (something waits to
be accepted), `cover` (the named repository is outside the installation, or the user cannot
access it), `init` (no registered repository, or not the named one), `station` (none of the
user's stations is registered in this installation; whether it is online is checked by
`next_steps`) and `first_issue` (publish the first Issue; a Proposal is optional). The
`first_issue` text also reminds of the "Collaborators only" setting for creating Issues,
which `setup` cannot read and never lists as a step. The
account's installation is asked for registrations first, then the others up to 14
(`mcp-registrations.ts`, shared with `next_steps`). A state that could not be read is
listed in `unread` and never guessed: when the next step depends on it, `next_step` is
null. A named repository that was renamed is answered with its current name to call again
with. When a basic read does not fit in the request, the call is `TRY_AGAIN`.

**Tools.** Each but the two docs tools acts with the signed-in user's own GitHub token, so a
write is made under their account and GitHub enforces their permission (R14.1). The account
and station tools run the Worker logic behind `gh nibfin`, so the same permission checks
apply. Each tool has a short display `title` (unique, plain English) next to its `name`,
and a `readOnlyHint` or `destructiveHint`. The title is written once, in the tool's
definition; `tools/list` gives it both at the top level and as `annotations.title`.
`mcp-descriptions.test.ts` checks the titles and the hints.

| Tool | Input | Answer |
| --- | --- | --- |
| `whoami` | none | the GitHub login and the Nibfin App installations the user can access, with `complete: false` when GitHub's list was cut at 300 |
| `setup` | `org?`, `repo?` (`OWNER/REPO`; its owner is the account, and an `org` that differs is `INVALID_ARGUMENT`) | `install_url`, this deployment's App install link; what `GET /installed` answers for the account, with `repo` including whether it covers that repository (`repos`, `complete`); `next_step` (`step`, `text`) or null; `steps_left`; `unread` (`account?`, `code`, `message`); `message` when `next_step` is null; `plugin` (recommended, when it is needed, its page); see "Setup steps" |
| `stations` | `org?` | `installation`, `hosts` as `GET /hosts` lists them (the user's own; every one for the admin), each with `serves`, the installations (`id`, `account`) it serves, and, for a station limited to repositories, `repos`; `complete`; a host's `created_at` is when the station was first registered with this installation, and registering it again keeps it; `next` (the steps to set up a first station: what it needs, the gh and Podman install links, then the terminal commands, ending with `gh nibfin init` in a repository of the shown installation only when the user registered none there) only when the user has no station in any installation and `complete` is true |
| `station_code` | `org?`, `repos?`, `yes?` | preview; with `yes`, `code` (shown this once) and `expires_at`, with `repos` when named; admin only. Without `repos` the code registers a verification-only station; with `repos` (each `owner/name`, registered by the user) a station limited to those repositories, which runs all their jobs, while their agent jobs go only to such stations. The preview says so. A user's own station is added with `gh nibfin station add` |
| `station_revoke` | `host` as `<user id>:<name>`, `org?`, `yes?` | preview with the station; with `yes`, `{state: "revoked", host, still_listed: false}` after reading the list back |
| `init` | `repo` as `OWNER/REPO`, `hash?`, `discovery?` | the plan of "Init" with its hash; with `hash`, what was applied and, where the subrequests allow, the read-back |
| `exclusion` | `repo`, `issue`, `option?` or `reply?`, `ref?`, `yes?` | without `option` and `reply`, the state (see "Exclusion"), named `repairing`, `choose` or `act`; with one, a preview of each change with the record's `ref`; with `yes` and that `ref`, the answer written and read back; a confirmed answer removes `pending` itself. A read adds `next` for a closed Issue (nothing to answer), for `choose` when the user can answer (the record's advice is for answering on GitHub; a confirmed answer here posts it and removes `pending`, so the user removes nothing) and for `act`: follow the steps; else, with a current comment whose code a person has to fix first (`CONFIG_INVALID`, `STAGE_IMAGE_BUILD_FAILED`, `AGENT_LOGIN_PROTECTION_FAILED`), fix what it names then `resume`, without `answer`; else, with a current comment, answer with `answer` (and, if it refuses, a GitHub comment then `resume`), and without one, `resume` when the user wants Nibfin to go on. With an older repair record that does not cover the current comment, a read also has `older_record`, and `next` first says that record may not fit this stop |
| `publish_plan` | `manifest` | "Publishing a plan": `ready` with the `writes`, the steps `left` and the `hash`; `refused` with every reason; or `partial` without a hash. Writes nothing |
| `publish_apply` | `manifest`, `hash` | `published` with every key and URL; `partial`, `refused` or `unconfirmed` with the URLs created and the steps `left` |
| `projects` | `org?` | the readable projects: `id`, `name`, `repos`, `latest` version |
| `project_create` | `name`, `repo`, `org?`, `yes?` | preview; with `yes`, the project read back |
| `project_rename` | `project`, `name`, `org?`, `yes?` | preview; with `yes`, the project read back |
| `project_attach`, `project_detach` | `project`, `repo`, `org?`, `yes?` | preview; with `yes`, the repositories read back |
| `proposal_read` | `project`, `version?`, `sections?`, `ids?`, `cursor?`, `org?` | a page of sections or rules; unknown ones in `missing` |
| `proposal_search` | `project`, `query`, `version?`, `cursor?`, `org?` | the rules whose text holds the query without regard to case, deleted ones marked |
| `proposal_edit` | `project`, `base`, `edits`, `impact?`, `org?`, `yes?` | preview of the ids, rules and impact; with `yes`, the new version, its rules and its impact read back |
| `proposal_versions` | `project`, `from?`, `version?`, `cursor?`, `org?` | a page of versions; with `version`, a page of that version's impact |
| `proposal_diff` | `project`, `from`, `to`, `org?` | the ids and sections that differ, with texts |
| `proposal_export` | `project`, `version?`, `cursor?`, `org?` | a slice of the markdown export |
| `import_proposal` | `project` (its id), `org?`, and `markdown` in the "Proposal export format" with `yes?`; or `markdown` with `part` and `of`; or `sha256` with `yes: true` | preview with the counts and the ids to be added; with `yes`, `{state: "imported", version, matches}`. A part answers what it held, the last one also the preview and `sha256` (see "Import in parts"). The client reads its source and converts other formats |
| `scope_guide` | none | `scope_skill`, `shape_investigation`, `writing_rules`, `chat_steps` and `build`, under "Planning in a chat" |
| `repo_tree` | `repo`, `ref?`, `path?`, `page?` | `entries` (`path`, `type`, `size?`), `page`, `next_page?`, `truncated?` |
| `repo_read` | `repo`, `path`, `ref?`, `start_line?`, `end_line?` | `path`, `ref`, `sha`, `start_line`, `end_line`, `total_lines`, `content`, `next_start_line?`, `line_cut?` |
| `code_search` | `repo`, `query`, `page?` | `total_count`, `incomplete_results`, `items` (`path`, `sha`, `fragments`), `page`, `next_page?`, `note?` |
| `issue_search` | `repo`, `state?`, `labels?`, `query?`, `cursor?` | `issues` with labels, Assignees and `blocked_by`, `total_count`, `next_cursor` |
| `docs_search` | `query` | `query`, `results`: at most 8 sections, best first, each with `title`, `heading` (`null` for a page's intro), `url` with its anchor, and `excerpt` |
| `docs_read` | `path` (a page URL or its path on the docs site), `start_line?` | `url`, `title`, `start_line`, `end_line`, `total_lines`, `content` (at most 1,000 lines and 64 KiB), `next_start_line?`, `line_cut?` |
| `usage_summary` | exactly one of `repo` or `project` (neither with a `cursor`), `org?`, `since?`, `until?` (`YYYY-MM-DD` or RFC 3339; at most 7 days, the last 7 by default), `cursor?` | of a repository: `repo`, `since`, `until`, `complete`, `covered?`, `next_cursor?`, `issues_counted`, `rows` (per stage and role: `runs`, `retries`, `tokens` and `retry_tokens` in four columns, `retry_share`, `models`, `partial`), `stages`, `total`, `models`, `top_tokens` and `top_retry_share` (at most 5 Issues each, with URLs), `skipped`, `notes`. Of a project, the last part: `org`, `project`, `since`, `until`, `complete`, `issues_counted`, the same tables over the whole project (each top Issue also with `repo`), `repos` (`repo`, `issues_counted`, `tokens`, `retry_tokens`, `retry_share`), `unread` (`repo`, `code`, `message`), `skipped`, `notes`; an intermediate part: `org`, `project`, `since`, `until`, `complete`, `progress`, `unread`, `next_cursor` |
| `issue_usage` | `repo`, `issue`, `cursor?` | `issue`, `usage` (`comment_url`, `updated_at`, `rows`, `stages`, `total`, `models`; `null` without a usage comment), `delivered` (of a `delivered` Issue: `comment_url` and `text`, the "Pull requests" and "Delivered" sections of its closing comment, `null` without those headings; else `null`), `skipped`, `complete`, `next_cursor?`, `notes` |
| `next_steps` | `repos?` (up to 100 `OWNER/REPO`; every repository you registered without it), `cursor?` (not with `repos`) | `actions` (at most 3, each `kind`, `rank`, `repo?` or `account?`, `reason`, `draft`), `more_may_exist`, `complete`, `unchecked` (`repo?` or `account?`, `check`, `code`, `message`), `unreadable`, `nothing_to_do`, `message?`, `next_cursor?` and `next?`; see "Next steps" |
| `view_person` | `labels?` | your open `scope` or `request` Issues assigned to you by repository, with their jobs and counts, and apart from them the manual Issues only you can do; see "Views" |
| `view_repo` | `repo` as `OWNER/REPO`, `labels?` | the repository's open Issues, their dependency edges and health; see "Views" |
| `view_hosts` | `org?`, `repo?`, `jobStage?`, `result?`, `cursor?`, `labels?` | the installation's stations and queue, the counts of the 24 h records, the newest ones and a page of the matching ones; see "Views" |
| `view_delivered` | `from?`, `to?` (RFC 3339 with an offset, or a date), `time_zone?` (IANA; UTC by default), `org?`, `project?` or `repo?`, `labels?` | `from`, `to`, `time_zone`, `scope` (`org?`, `project?`, `repo?`), `total`, `repos` (`repo`, `total`), `days` (`date`, `total`, `repos` as `repo` and `count`, `complete`, `incomplete?` as `code` and `message`), `complete`; see "Delivered trend" |
| `card_text` | none | `strings` (each key of the cards' fixed text to its English text), `message?` (when `strings` is empty); see "In-chat view" |
| `quality_guide` | none | `method`, `report_format`; see "Quality review" |
| `issue_read` | `repo`, `issue`, `cursor?`, `raw?` | `repo`, `number`, `title`, `url`, `state`, `state_reason`, `labels`, `created_at`, `closed_at`, `body` (first page), `comments` (`author`, `created_at`, `url`, `body`), `comments_total`, `complete`, `next_cursor?`; see "Quality review" |
| `quality_metrics` | `repo?` or `project?`, `org?`, `from?`, `to?`, `time_zone?` (as `view_delivered`), `cursor?` | the last part: `from`, `to`, `time_zone`, `scope`, `period` (a block and `days`), `previous` (`from`, `to`, a block and `days`), `repos?` (of a project: `repo`, `period`, `previous`), `closed` (`repo`, `number`, `title`, `url`, `closed_at`, `delivered`), `complete`; an intermediate part: `from`, `to`, `time_zone`, `scope`, `complete`, `progress`, `stopped`, `closed`, `next_cursor`; see "Quality review" |
| `host_upgrade` | `installation`, `host` | the `upgrade` command (see "Host commands") |
| `host_jobs` | `installation`, `host`, `jobs` (1 to 64 or `auto`) | the `jobs` command |
| `host_remove_provider` | `installation`, `host`, `provider`, `mode` | the `remove_provider` command |
| `host_serve_installation` | `installation`, `host`, `target_installation`, `mode` | the `serve_installation` command |
| `host_command` | `installation`, `id` | whether a command finished; how far an unfinished one has come; its outcome, result and preview (see "Host commands") |

**Publishing a plan.** `publish_plan` and `publish_apply` publish a plan made in chat
with the Scope skill's Publish rules (R14.18). `manifest` is one object:

- `plan`: 1 to 64 letters, digits, `.`, `_` or `-`; every body gets the line
  `Plan: <id>`.
- `conclusion`: the `PLAN_READY` conclusion the user saw. It is echoed back, never
  stored or verified.
- `issues`: `{key, repository, title, body, assignees, manual?}`. A body has the five
  sections of the Scope skill's "Issue body" as headings, and may name an Issue created
  before it as `{{key}}`, which becomes `owner/repo#n`. `manual: true` marks work only a
  person can do (R3.75 to R3.77): its body has the headings `What to do`,
  `Why a person` and `When done` instead, and any other value than a boolean is
  `MANIFEST_INVALID`. The preview shows it as "manual, no `scope`". The body of an
  automatic Issue also has one line `Proposal rules: ` followed by rule ids separated by
  `, ` or by `none` (R3.74).
- `edges`: `{blocked: <key>, blocked_by: <key> | "owner/repo#n"}`.

One manifest holds at most 10 Issues, 3 repositories, 6 pairs of a repository and an
Assignee and 4 existing blockers, so its checks fit in one request; a larger plan is
split. The whole message is at most 64 KiB.

`publish_apply` takes only the previewed manifest (`PLAN_CHANGED`) and writes in
order: every Issue with its Assignees, every native Blocked by (read back in both
directions), and only then `scope` (R3.5). It keeps no state. A call that runs out of
subrequests answers `partial`, and the next one with the same manifest and hash goes
on from what GitHub holds. A write whose outcome stays unknown is `unconfirmed` and is
not sent again in that call.

Both tools answer before an MCP client gives up, commonly after 60 s. The time counts
from the tool's start, over both runs when the user token is refreshed, and covers every
read of GitHub and the call to the installation's object. Checks and other reads end at
35 s, and a retry wait that would reach it is not started. A `publish_plan` whose checks
did not finish answers `partial` without a hash and says that GitHub was slow, nothing
was written and the same call can be made again. `publish_apply` starts no step and
sends no write after 35 s, and answers `partial` with the Issues and the steps `left`.
A write already sent is waited for until 40 s and is still read back until 50 s: one
that took effect counts, one that did not stays in `left`, and a read-back that does
not finish is `unconfirmed`.

A manual Issue is created with its Assignees and linked in the same order and with the
same read-backs, but it never gets `scope`; only the other Issues do, after every Issue
and edge has read back. A manual Issue may be on either side of an edge, and only a
manual Issue of the same plan, or an existing open manual Issue (no `scope`, no
`request`, with an Assignee, neither `pending` nor `pause`; R3.77), can block the plan's
other Issues without `scope`; the same rule applies to an open Issue blocking an
existing blocker, and the preview marks an existing manual blocker. Any other existing
Issue without `scope` is `BLOCKER_NOT_IN_DELIVERY`. A manual Issue is done on a rerun once it exists and its
planned edges are present; people act on it quickly, so a rerun does not refuse one
that was closed or whose body or Assignees changed, and only adds its missing edges.
A person then adds `delivered` and closes it to release what waits on it.

What is already published is found in each repository by the plan line, from two reads:
the caller's own Issues, newest first, up to 2 pages of 100 (search may lag behind new
ones), and one search for the line, whoever created the Issue. A lookup that cannot be
completed, including a search with more than 100 matches, is never read as "nothing
published". An Issue the caller's newer ones pushed past those pages, or another user's,
that search does not yet know can be missed; a later call then reports two Issues for
one key and writes no more.

| Code | Reason |
| --- | --- |
| `MANIFEST_INVALID` | the manifest's structure or caps |
| `REPO_WRITE_REQUIRED` | no write access to a target repository |
| `REPO_NOT_REGISTERED` | a target repository the caller has not registered (R5.50) |
| `NOT_ASSIGNABLE` | an Assignee the repository cannot assign |
| `SECTION_MISSING` | a body without a required section (the manual ones for a manual Issue) |
| `RULES_LINE_INVALID` | a not yet published automatic Issue without exactly one well-formed `Proposal rules:` line |
| `RULE_UNKNOWN` | a rules line naming an id that the latest Proposal of the repository's project does not have or marks as deleted |
| `CYCLE` | the planned edges have a cycle |
| `BLOCKER_NOT_IN_DELIVERY` | an existing blocker, or an open Issue blocking it, that is not an open Issue (not a pull request) with an Assignee and `scope` or, as a manual Issue, without `request`, or has `pending` or `pause` |
| `DUPLICATE_ISSUE` | an Issue with the same title without the plan line, not closed as not planned or duplicate |
| `PLAN_CONFLICT` | an Issue of the plan by another user, two for one key, one the manifest does not name, or an automatic one changed before it got `scope`; never a manual Issue |
| `PLAN_ISSUE_CLOSED` | a published automatic Issue was closed while writes are left; never a manual Issue |
| `PLAN_LOOKUP_INCOMPLETE` | the Issues could not all be read |

The rule ids are read with the caller's token from the installation's object: the
projects the caller can read, matched to the repository by its GitHub id, and the named
rules of the project's latest version. The one call that asks an installation for the
registrations (`POST /repos`) asks this too, so the ids take no further subrequest and
the largest manifest still fits. When the repository is in no such project, the
project has no Proposal yet or a read fails, only the format is checked, and a `ready`
or `refused` answer of `publish_plan` says in `notes` which ids were not checked and why.

The Proposal tools answer pages as under "Projects and Proposals"; `sections` takes
section numbers, or `{position}` for a section without one; `sections` or `ids` are
sent again with the `cursor`. `proposal_edit` and
`project_create` carry the writing rules (R14.8) in their descriptions, and
`proposal_edit` how to fill in the impact: look at each repository before answering,
and a repository must change when its code, tests, documentation or settings have to
follow the rule, one that holds only the project's tests included. A confirmed
change that does not read back is `PROJECT_NOT_CONFIRMED` or `PROPOSAL_NOT_CONFIRMED`.
One message, and so one batch, is at most 64 KiB; only a message of `import_proposal`
may be larger, enough for an export of the largest size.

- **`org`** is the login of the account the App is installed on, matched without case;
  without it, the signed-in user's. `init` takes no `org`: it finds the installation
  from the repository. When the user reaches no installation on it, every tool that
  takes `org` but `setup` answers `NOT_INSTALLED`, pointing to `setup`. A `project` is
  looked up on that one account only, so the message of `PROJECT_UNKNOWN` names the
  account searched, says that the project is not there or none of its repositories can be
  read, and that a project of another account needs that account as `org`. The message of
  `REPO_ADMIN_REQUIRED` for a repository not listed to the user names that account too,
  and says that the App must be installed on the repository there and the user must have
  access to it.
- **Host tools.** `installation` is the installation's id and `host` the name of one of
  the signed-in user's own hosts. `host_upgrade` and `host_jobs` take no `mode` and always
  send `apply`, with no preview (R14.15). The descriptions of `host_remove_provider` and
  `host_serve_installation` ask the model to run `mode: "plan"` first and `apply` only
  after the user has confirmed.
- **`yes`.** An account, station or Proposal tool that changes something only previews
  without `yes: true` and changes nothing; its description asks the model to call again
  with it only after the user has confirmed (R5.21). A part of `import_proposal`, which
  takes no `yes`, is staged but leaves the project unchanged. `init` takes the previewed
  plan's `hash` instead of `yes`, so it applies only that plan.
- **`init`.** It says to call again with the same `hash` when applying or reading back
  did not fit in the request, names the `discovery` to pass back with any call again, and
  says when none of the user's stations serves the installation.
- **`serves` and `complete`.** Only the user's own stations are looked up in other
  installations, at most 14 of them besides the shown one, to stay within a request's 50
  subrequests; another user's station lists the shown one only. `complete` is false when
  installations were left out.
- **Errors.** Arguments outside a tool's schema are the JSON-RPC error `-32602`, except
  for the Issue tools below. A refusal
  is a tool result with `isError: true` and a text `<code>: <message>`, followed by one
  line for each reason; `structuredContent` holds `code`, `message` and any further
  fields, such as `install_url` or `reasons`. Codes are for example `NOT_ADMIN`, `HOST_NOT_FOUND` or
  `REVOKE_NOT_CONFIRMED`. A used up quota is told as
  under "Cloudflare quota". A signed-in user's GitHub token that GitHub refuses is
  refreshed once and the tool runs again; if it is still refused, the grant is signed out
  and the answer is `401`. A refused user access token sent as the Bearer is `401` at
  once.

**Issue tools.** Each GitHub call of these, GraphQL included, is retried up to 3 times
(R4.37); an Issue or comment is sent again only after GitHub shows the earlier attempt
created none (R4.38). They read their arguments themselves: wrong ones are a failed tool with
`ARGUMENTS_INVALID`. The listed code of a refusal starts the text of a result with
`isError: true`.

| Tool and arguments | What it does |
| --- | --- |
| `request {repo, title, body, confirm?}` | Files an Issue labelled `request` and assigned to the user, for the Scope stage (R3.2). Needs triage or higher. An open Issue the user created with the same title (among 100) is taken as this request and none is created. Answers `{repo, issue, url, title, labelled, assigned, existing}` |
| `answer {repo, issue, text, confirm?}` | Comments `text` as given on an open `pending` Issue, then removes `pending`; an identical last comment of the user is not posted again. Needs triage or higher. Answers `{repo, issue, url, comment_url, pending: false}` |
| `pause {issues}` | Adds `pause` to 1 to 20 `{repo, issue}` |
| `resume {issues}` | Removes `pause` and `pending` from 1 to 20 `{repo, issue}` (R5.51) |

`request` and `answer` preview first (R5.21): without `confirm: true` they write
nothing and answer each item's current value and value after, or "no change needed". The
confirmed call checks everything again, writes and reads back.

`answer` refuses with `EXCLUSION_RECORD`, writing nothing, an Issue whose stop Nibfin's
exclusion record covers: a `repair` comment as new as the latest `pending` or
`scope-request` note of a Bot, or one without such a note. Use the `exclusion` tool
there; in the state `act`, follow the advice, then `resume`.

`pause` and `resume` ask for no confirmation (R5.52): one GraphQL query, one mutation
and one read-back query. They answer `{issues: [{repo, issue, paused, pending, code?}]}`,
with `isError` only when no Issue reached the target state. An Issue with a `code` was
skipped or, for `NOT_CONFIRMED`, not read back as changed.

| Code | Meaning |
| --- | --- |
| `ARGUMENTS_INVALID` | The arguments do not match the tool's schema |
| `TRIAGE_REQUIRED` | The user lacks triage on the repository (R9.20) |
| `REPO_NOT_FOUND` | `request`: no such repository for the user, or the App is not installed on it |
| `REQUEST_INCOMPLETE` | `request`: the Issue lacks the label or the Assignee; the text names it |
| `ISSUE_NOT_FOUND` | No such Issue (a pull request number too, for `pause` and `resume`) |
| `NOT_AN_ISSUE`, `ISSUE_CLOSED`, `NOT_PENDING` | `answer`: not an open `pending` Issue |
| `ISSUE_TOO_LONG` | `answer`: over 500 comments; answer on GitHub |
| `EXCLUSION_RECORD` | `answer`: see above |
| `PENDING_NOT_REMOVED` | `answer`: the comment is posted but `pending` stayed |
| `LABEL_MISSING` | `pause`: the repository has no `pause` label |
| `PERMISSION_UNKNOWN` | `pause`, `resume`: GraphQL named no permission and the call had read nine repositories already |
| `NOT_CONFIRMED` | `pause`, `resume`: the read-back does not show the change |
| `GITHUB_UNAVAILABLE` | GitHub failed after the retries |

**Planning in a chat** (R14.18). `scope_guide`, `repo_tree`, `repo_read`, `code_search` and
`issue_search` are read-only.

- **Guide.** `scope_guide` answers `skills/scope/SKILL.md` and the "Investigation for
  Scope" section of `skills/shape/SKILL.md` from the commit the bundle is built from (the
  image build inserts both with `--define`), the Proposal writing rules (R14.8) and the
  steps of planning in a chat. Those steps name first what the two texts ask that a chat
  cannot do or that only the unattended stage has, and what to do instead: pull requests,
  releases and commit history, other services' documentation, requests, runs without a
  later turn and changes to existing Issues. It calls no GitHub API. A bundle built without them, as
  under `wrangler dev`, answers `503 GUIDE_NOT_BUNDLED`.
- **Tree.** Without `path`, the whole tree at `ref` or the default branch, 1,000 entries a
  page. When GitHub truncates it, the answer holds the root entries only with
  `truncated: true`, and each directory is listed with `path` (at most 1,000 entries,
  marked `truncated` at that many). A `path` that is a file is `400 NOT_A_DIRECTORY`.
- **Read.** At most 1,000 lines and 64 KiB of text an answer, continued at
  `next_start_line`; a single line over 64 KiB is cut (`line_cut`). Errors:
  `400 NOT_A_FILE` (a directory or submodule), `413 FILE_TOO_LARGE` (over 1 MB),
  `415 BINARY_FILE` (not UTF-8 text) and `400 INVALID_ARGUMENT` for a range past the end.
- **Code search.** One repository, its default branch, files under 384 KB, 50 results a
  page and at most 1,000; GitHub allows 10 searches a minute. A query holds at most 256
  characters and five `AND`, `OR` or `NOT`, no `repo:`, `org:` or `user:`, and closes its
  quotes. A search GitHub does not accept is `400 QUERY_INVALID`, which it also answers
  for a repository the user cannot see. An answer with `incomplete_results: true` or
  `total_count: 0`, or a first page without `items`, has a `note`: GitHub may have missed
  code, so the answer does not prove it is absent, and `repo_tree` and `repo_read` read
  the files directly.
- **Issues.** One GraphQL call a page of 50: newest first, or what `query` finds (at most
  1,000 results). Pull requests are not listed. `labels_complete`, `assignees_complete`
  or `blocked_by_complete` is `false` where an Issue has more than the 20 labels, 10
  Assignees or 20 blockers listed.
- **Refusals and retries.** A repository, path or ref GitHub does not show the user,
  one outside the App's installation included, is `404 NOT_FOUND` without a retry
  (R4.39). Every other GitHub failure, a GraphQL error in a 200 answer included, is
  retried 3 times (R4.37) and then `502 GITHUB_UNAVAILABLE`, a 403 or a rate limit
  included.
- **Nothing is kept.** Code, Issues and queries pass through to the chat; the Worker
  neither stores nor logs them (R2.12).

**Views** (R9.14, R14.3, R14.17). `view_person`, `view_repo` and `view_hosts` are
read-only. Each answers a short text summary, then the data as JSON. GitHub is read with
the user's token, and jobs and stations come from the installation's `GET /status` as
that user may see it (R2.13, R5.43, R5.60). Data only a station has (the image version,
memory) is not shown. A job result of `ISSUE_CLOSED` (the job's Issue was closed while
it ran, R4.58) is not a failure: the views tell it apart as stopped.

- **Person.** The open Issues with `scope` or `request` assigned to the user, as
  `repos`. Each Issue has its `stage`, its open blockers as `blockedBy` (closed ones are
  left out), its newest finished Nibfin job under `jobs` (see "Jobs of an Issue") and,
  with `pending`, its state under `repair` (`repairing`, `choose` or `act`), by the same
  rule as `exclusion`. `summary` holds the counts by stage (from labels alone: `scope`,
  `shape`, `deliver`, `done` and `none` for no stage, which add up to `open`),
  `needs_you` (with `pending` and not being repaired, also when the state was not read),
  `paused` (the other Issues with `pause`; an Issue with both labels is in `needs_you`,
  or in `paused` while Nibfin repairs it), `repairing`, `blocked` (the listed Issues
  waiting on at least one open Issue, which still count under their stage), the latest
  conclusions and the user's own
  online stations: `stations.count` is the stations, `total` and `busy` the job slots
  across them. For a station that serves several installations, `busy` adds up their
  jobs and `total` is that plus the largest number of free places one of them was told,
  but never more than the station's `jobLimit` when one is told (the smallest, if they
  differ), while `busy` stays the sum and can pass it for a short time (see "Job
  counts"). `stations.sharesPlaces` is `true` when any counted station shares its places
  with another account, `false` when all say that they do not, else absent; when `true`
  the text summary says that some places are shared, and that account's jobs may not all
  be counted.
  Each Issue of `summary.issues` has `openBlockers`, its open blockers, and `nextJob`
  (see "Next job").
  An Issue's `latestRun` is
  `running`, `succeeded`, `failed`, `stopped` (its newest job ended `ISSUE_CLOSED`;
  successful `route` jobs are left out, see "Jobs of an Issue"),
  `none` (no running job and no such finished job in the last 24 hours that the user may
  see) or, when its jobs were not read, `null`. `summary.runs` counts the listed Issues by
  `latestRun` (`running`, `succeeded`, `failed`, `stopped`; `none` and `null` are not
  counted), not by their `runs`; its `complete` is `false` when not all Issues and jobs
  were read. `state` in `summary.issues` is a `pending` Issue's exclusion state
  (`repairing`, `choose`, `act`), not open or closed; it is `null` without `pending` or
  when not read.
  `nibfinRepos` is under "Nibfin repositories" below.
- **Manual issues** (R14.38, R3.75). The person view also answers `manualIssues`, the
  open Issues that Nibfin never runs and the user does: assigned to the user, in one of
  `nibfinRepos`, without the labels `scope`, `request` and `delivered`, and either with
  at least one open Issue waiting for them through GitHub's native Blocked by or with all
  of the headings "What to do", "Why a person" and "When done" in their body. Each entry
  has `repo`, `number`, `title`, `url`, `labels`, `pause`, `pending`, `openBlockers`,
  `blocking` (the open Issues that wait for it) and `ready` (no open blocker, `pending`
  or `pause`), and nothing of the body. Ready ones come first; within both groups the ones
  that more Issues wait for, then by repository and number. They are not part of
  `repos` or of any count in `summary`; the text summary counts those that can be done
  now and those waiting. They are read in one GraphQL search after the Nibfin
  repositories, which must use `type: ISSUE_ADVANCED`: the `ISSUE` type finds nothing
  for `is:blocking` and gives no error. At most 100 candidates are read, and
  `manualIssuesTruncated` says that GitHub has more, so that more may exist, also
  beside an empty list. Otherwise `[]` means that there is none. When they were not
  read, `manualIssues` is `null` with `manualIssuesError`: the search failed, no
  subrequest was left, or `nibfinRepos` was not read (then the error is
  `nibfinReposError`'s).
- **Jobs of an Issue.** In the person and repo views, `jobs` holds at most one entry:
  the finished job of the last 24 hours that ended last, also while another job runs. A
  `route` job that ended `success` is left out, here and in `latestRun`, as it only
  chooses the next step and would hide an earlier result; with any other result it
  counts. `jobs` is `[]` (and `latestRun` `none`, or `running` while a job runs) when no
  job that the user may see finished in the last 24 hours or only such jobs did, and
  absent beside `jobsError` when the jobs were not read.
  Running and queued jobs are under `liveJobs`. `view_hosts` with `repo`, and with
  `org` when another account owns the repository, lists all finished jobs of the last 24
  hours, successful `route` jobs included, 50 a page.
- **Next job.** Each Issue of `summary.issues` in both views has `nextJob`: `running`;
  `queued` (its next job has nothing blocking it); `waiting` (something does; the reason
  is under `liveJobs`); or `null` (no running or queued job, or the jobs were not read,
  and then `latestRun` is `null` too). A job that waits on its station
  (`STATION_FULL`) makes `nextJob` `waiting` and is not a running job. `latestRun` is
  `running` while a job runs and
  otherwise the last finished job's outcome (successful `route` jobs left out), also beside a queued or waiting
  `nextJob`, so a `succeeded` one does not mean that the Issue's work is finished. The text summary
  counts the listed Issues whose `nextJob` is `queued` or `waiting`.
- **Repeated Deliver.** `summary.repeated` of the person and repo views is always a list
  of `{repo, number, url, delivers, lastDeliverEndedAt}`: the listed Issues without the
  `delivered` label with at least two finished `deliver` jobs that ended `success` among
  all their records of the last 24 hours (not only the one under `jobs`), whatever their
  stage. `delivers` counts those jobs and `lastDeliverEndedAt` is when the newest of them ended. Most repetitions come
  first, then by repository and number. The text summary names them with their counts in
  one line, and has no such line when the list is empty. A `success` means only that the
  run ended normally, not that the Issue was delivered. The list is only a count: it
  names no cause, is not part of `needs_you`, and leaves out an Issue whose jobs were
  not read.
- **Repo.** All open Issues with the same data, except that `blockedBy` and `edges`
  keep closed blockers too (told by their `state`), the newest visible job record as
  `lastJob`, and `health`: `runs`
  (`success`, `failed`, `stopped` for `ISSUE_CLOSED`, or `none in 24 h`) and `worker` (whether it answered, with the
  queue counts). `health.runs` is the outcome of the repository's last Nibfin job in the
  last 24 hours that the user may see, and `null` when the status was not read. It and
  `lastJob` take a job of any stage, a successful `route` included. `summary.blocked` and
  `openBlockers`, `nextJob` and `state` in `summary.issues` are as for the person view.
  There is no `summary.runs`. It answers `nibfinRepos` too.
- **Hosts.** The installation's stations, queue, running and waiting jobs with why they
  wait, the diagnostics and the records of the last 24 hours (see "Records"). `repos`
  holds the installation's registrations as `{repo, worker}`, `worker` being the Worker's origin,
  in the scope below, with no listing from GitHub; a failed read is `repos: null` with
  `reposError`, whether or not the status was read. Of a station, `shared` is its agent
  jobs: `total` is how many it can run at once for this installation now (0 while it is
  offline or takes only verification stages) and `busy` how many it has. `slots` is the
  older per-provider form of that total, which `shared` replaces. `verification` is its
  number of places for verification stages, apart from `shared`, and its `busy` is its
  running jobs of every kind, verification stages and light jobs (which use no agent)
  included. A job that waits on the station for a place (`STATION_FULL`, see "Status
  jobs") is in neither `busy` count. A station's jobs and both `busy` counts are only those of the installation
  asked for. A station tells each installation it serves the places free for it, so
  `shared.total` can be lower, even 0, while it works for another one: it can look idle
  here while it is busy there, and a call with that account as `org` can show that work,
  if the user has access to that account. `jobLimit` and `sharesPlaces` say whether
  its places are shared and give its whole limit (see "Job counts"). In
  `queue`, `shared` and `verification` are the `total` and `busy` places over the
  visible online stations, and `sharesPlaces` is `true` when any of them shares its
  places, `false` when there is at least one and all say that they do not, else absent.
  The text summary adds a line when places are shared. The text summary counts the records
  that succeeded, failed and stopped (`ISSUE_CLOSED`) apart, from `summary`.
- **Waiting note.** When a job listed in the answer of any of the three views waits with
  `NO_FREE_SLOT` or `STATION_FULL`, the answer has a top-level `waitingNote`, a short
  text for the model to pass on; otherwise, and when the jobs were not read, the field is
  absent. It explains only the codes that are listed: with `NO_FREE_SLOT`, that the job
  starts by itself when a place becomes free on a connected station that may run it; with
  `STATION_FULL`, that the job was sent to the station named in `station`, which has no
  free place for it now, and starts there by itself when one becomes free. For both it
  says that a station's total counts only the places this account's jobs use or could
  take now, and that a total that stays 0 while the station does no other work calls for
  checking the station with `gh nibfin status`. What it says of another account follows
  `sharesPlaces` over the stations of the answer (for the person view, all stations of
  the statuses read): when `true`, that a station shares its places with another account,
  so a total can be 0 while it works for that account; when absent, that the total can be
  0 while the station works for another account it also serves, which is only a
  possibility; when `false`, nothing about another account. A total can be 0 for other
  reasons too, such as a station that takes no agent jobs, and the Worker cannot tell
  them apart.
- **Records** (R14.22). `summary` is `{success, failed, ISSUE_CLOSED}` over all visible
  records, whatever the filters. `recent` is the newest 20 of any result. `records` is a
  page of 50 matching records, newest first by `endedAt`; `recordsTotal` counts all that
  match and `next`, absent on the last page, is sent back as `cursor`. Without filters,
  the records whose result is not `success` match. `repo` (`OWNER/REPO`, without case),
  `jobStage` (a job's stage; Accept has no job of its own, it runs inside `deliver` jobs
  and is found under `deliver`; a rejection by Accept sends the work back to the Writer
  within the same job, so it does not by itself fail that job and the records do not show
  it) and `result` (`success`, `failed` for every failure, `ISSUE_CLOSED` or one exact
  code) replace that default and must all hold. A cursor is
  `<endedAt>.<hash>.<n>`: the end time and a hash of the last record given, and how many
  with both have been given, so the pages stay right while the 24-hour window moves;
  another form is `422 CURSOR_INVALID`. A record of an Issue job has `issueUrl`, built
  without a read; Nibfin's comment there gives the reason of a failure, which the Worker
  does not store (R2.12).
- **Stages** (R14.23). The `stage` of an Issue comes from its labels alone: without
  `scope`, `scope` with `request` and `null` otherwise; with `scope`, `done` with
  `delivered`, else `deliver` with `shaped`, else `shape`.
- **Issue states** (R14.21). Each record of an Issue job in `records` and `recent` has
  that Issue's current state: `issueState: "open"`; `issueState: "closed"` with
  `issueStateReason` (`completed`, `not_planned`, `duplicate`, or `null` when GitHub
  gives none); or, when it was not read, `issueStateError` and no `issueState`. Records
  of commits and verifications have none of these. They are read with the user's token,
  only for the at most 70 records of the answer: one GraphQL call for each repository,
  at most 10 calls, the repositories of the `recent` records first.
- **Nibfin repositories** (R5.46, R5.50, R9.16). `nibfinRepos` of the person and repo
  answers lists `{repo, url, visibility, permission}`, each repository once, by name
  without case. A member gets the repositories they registered, and an installation's
  admin every one registered in it (R14.17), from `GET /mine` of each installation the
  user reaches; only an admin's request there carries the admin header. The rest comes
  from GitHub's "List repositories accessible to the user access token", paged once for
  each installation with registrations and never asked for one repository. A registered
  repository that a complete listing lacks is left out: the user has no explicit access
  to it (R2.13), or it was renamed since its registration. A list that cannot be read
  whole is `null` with `nibfinReposError`, never a part of it: `GITHUB_UNAVAILABLE`,
  `ORG_MEMBERSHIP_UNREADABLE` (the admin role could not be read), `WORKER_FAILED`, or
  `SUBREQUESTS_LIMITED` (no subrequest left, more than 30 installations reached, or a
  registered repository not found within 3 pages of 100).
- **Schema** (R5.47). The objects follow gh-nibfin's `schema/status.schema.json`:
  `repos[*]` is a `status.RepoIssues`, each Issue a `status.Issue`, `liveJobs[*]` a
  `status.WorkerJob`, `lastJob` a `status.WorkerRecord`, `health.worker.queue` a
  `status.WorkerQueue`, and the whole `view_hosts` data a `status.WorkerReport`.
  `nibfinRepos[*]` is a `status.NibfinRepo`, `repos[*]` of `view_hosts` a
  `status.Registration`. The additions that the schema does not have (R14.17) are
  `manualIssues` with its error and truncation flag, `summary`, `recent`, `recordsTotal` and `next` of `view_hosts`; `issueUrl`,
  `issueState`, `issueStateReason` and `issueStateError` of its records, those of
  `recent` included; `stage` of an Issue;
  `station` of a `status.WorkerJob`; `jobLimit` of a host and `sharesPlaces` of a
  host, of `queue` and of `summary.stations`; and `waitingNote`. `records` is a page, not every record
  (R14.22). The person and repo answers as a whole are the tools' own, as `PersonView`
  and `RepoView` require local data. `testdata/status.schema.json` is a copy of
  gh-nibfin's at commit `04a6c7f`, which the tests check against.
- **Fixed gaps.** Each Issue's `runs` is always `null`, with no error field, as workflow runs are not
  read; Nibfin's jobs are under `jobs`. Running and waiting jobs have no start time, so
  they are in `liveJobs`, not in `jobs`.
- **Caps.** 100 Issues of the person and 200 of a repository (`truncated` marks more), 20
  `pending` states, 50 records a page and 20 recent ones, 10 Issue state calls (for the
  Issues of those at most 70 records) and, for the person, 3 installations and 100
  candidates for manual Issues. The Issue states of `view_hosts`, and the Nibfin
  repositories of the other views, are read after the rest, so they take no room from
  it; the person view's manual Issues come after its Nibfin repositories. Each
  installation reached costs a call to its object, each organization a membership read
  and each installation with registrations a listing page or more.
- **Partial results.** What could not be read carries an error (`issuesError`,
  `pendingCommentError`, `jobsError`, `lastJobError`, `statusError`, `reposError`,
  `nibfinReposError`, `manualIssuesError`, `issueStateError`) and the rest is answered. `SUBREQUESTS_LIMITED` is a cap or the request's 50 subrequests;
  `ISSUE_HISTORY_TOO_LONG` is a history beyond what one read holds (100 comments, 50
  label removals), which `exclusion` reads. Only a failed first read of the user or of
  the Issues, a repository the user cannot see and, for `view_hosts`, an account without
  the App refuse the whole call.
- **Nothing is kept** (R2.12).

**Card text** (R14.35). The four card tools take an optional `labels`: the card's fixed
text translated by the user's Claude. The Worker accepts it whatever its value (the schema
has no type for it), never reads, logs or stores it, and a call with it answers exactly as
without it; the view falls back to English for a bad value. The keys and English text come
from `card_text`, not from a tool description; see "In-chat view".

**Delivered trend** (R14.28). `view_delivered` is read-only and counts the Issues closed
with `delivered` (R9.41) on each day of a period. It answers a text with the counts per day
and per repository, for clients without cards, then the JSON; it opens the delivered trend
card (R14.29).

- **Period.** `from` and `to` are RFC 3339 times with `Z` or an offset, or dates: a date is
  its first instant for `from` and its last for `to`. `to` is now by default, `from` the
  start of the date 6 days before `to`'s. Days are the calendar dates of `time_zone` (UTC
  without it), oldest first; the first and last count only the time inside the period. A
  period covers at most 14 dates.
- **Scope.** Without a filter, every repository the user has explicit access to in every
  installation they reach. `org` narrows it to that account's installation. `project` (an
  id, looked up as `projects` does, in `org`'s or the user's own installation) narrows it to
  the project's repositories, matched by id. `repo` names one repository; its owner gives
  the installation. `repos` in the answer holds the repositories with at least one count.
- **Reads.** One search per installation, paged over the whole period, not one per day:
  `is:issue is:closed label:delivered closed:<from>..<to>` with `user:`, `org:` or, for
  `repo`, `repo:`, a second wider at each end. A result counts only if it is no pull
  request, has `delivered`, was closed inside the period and is of a repository in scope.
- **Limits.** A request has 50 subrequests, a listing 3 pages of 100, a search 1,000
  results, and GitHub allows each user 30 searches a minute, shared with all their other
  searches. A search cannot be cut off at a date, so when one stops or falls short every
  day of the period has `complete: false` and the reasons under `incomplete`, the counts
  read are kept, and nothing is estimated: `SUBREQUESTS_LIMITED` (no subrequest left),
  `RATE_LIMITED` (no further search is made), `SEARCH_INCOMPLETE` (GitHub's search timed
  out), `SEARCH_CAPPED` (over 1,000 results), `LISTING_CAPPED` (an installation or
  repository listing was cut) and `GITHUB_UNAVAILABLE` (another failure of a search or of
  a later installation's listing).
- **Refusals.** `INVALID_ARGUMENT` (an unreadable time, `from` after `to`, over 14 days, an
  unknown time zone, both `project` and `repo`, or an `org` other than `repo`'s owner),
  `NOT_INSTALLED`, `NOT_FOUND` (a repository the user cannot see), `PROJECT_UNKNOWN` (its
  message as under **`org`** above) and `TRY_AGAIN` (no subrequest left before anything
  was read). A refused token is `401`.
- **Nothing is stored** (R2.12).

**Quality review** (R14.30, R14.31). Three read-only tools let the user's Claude review
how automated work went over a period. The Worker runs no AI (R1.16) and schedules
nothing (R1.15): Claude reads the Issues and writes the report in the chat, and a
recurring report is the user's own client scheduling. They answer text and JSON, and no
card.

- **Guide.** `quality_guide` answers the reading method and the report format bundled with
  the Worker (`quality-guide.ts`), the same on every call of one build. Step 5 sends a
  lesson for an `extend` file to the user's own Claude Code with the Nibfin MCP plugin, with
  a sentence to say, as a maintenance pull request the user merges (R14.34).
- **One Issue.** `issue_read` reads an Issue and its comments with one GraphQL call. A
  page holds at most 10 comments, and fewer once the bodies in the answer would pass 64 KiB
  (at least one comment always comes). `next_cursor` holds the last comment's GraphQL
  cursor; only the first page has `body`. It reads any repository the user's token
  reaches, as `issue_search` does. A pull request is `INVALID_ARGUMENT`, a missing or
  invisible Issue or repository `NOT_FOUND`, and a cursor of another Issue
  `CURSOR_INVALID`.
- **Hidden data.** By default each HTML comment (`<!-- … -->`, across lines) over 200
  characters in the body and in every comment is answered as
  `<!-- removed: N characters -->`, N being its length: Nibfin hides machine data there,
  such as a usage comment's `usage-data` block. Short markers such as
  `<!-- nibfin:shape -->` stay. The 64 KiB of a page are counted on the answered bodies.
  `raw: true` answers the text unchanged; it applies to that call only, so pass it again
  with `cursor`.
- **Scope and period.** `quality_metrics` takes exactly one of `repo` or `project` (`org`
  only locates the project, and with `repo` must be its owner). `from`, `to` and
  `time_zone` are as `view_delivered`'s, but a period covers at most 7 dates. The
  previous period is the same length of time, ending just before `from`.
- **Blocks.** Each day of both periods and each whole period has: `delivered` (Issues
  closed with `delivered`, as R9.41); `lead_time_median_hours` (creation to close);
  `pending_share` (`numerator`: delivered Issues that had `pending`, `denominator`: the
  delivered ones, `value`); `pending_median_hours` (over the Issues that had `pending`);
  `reopens`; `complete` and `incomplete?`. The first four belong to the day the Issue was
  closed, a reopening to the day of its event. An Issue's `pending` time is the sum of its
  spells, each ending when the label is removed or the Issue is closed, a spell begun
  before the period included. A median of an even count is the mean of the middle two;
  hours have one decimal. Pull requests never count.
- **Reads.** GraphQL lists each repository's Issues updated since the previous period's
  start, 50 a page, oldest created first, each with its `pending` label events and its
  reopenings. The REST events would take one call per Issue, or dozens of pages of a
  repository's event feed, more than the 50 subrequests of a request. A request reads at
  most 4 pages, to stay within the CPU time of Workers Free.
- **Parts.** A read one request does not finish goes on with another: the client calls
  again with `next_cursor` until an answer has none, and does no arithmetic. An
  intermediate part has no blocks: `complete` is `false`, `progress` says how far the read
  got (`repos` `finished` of `total`, `issues_read`, and `delivered` in the `period` and the
  `previous` one so far) and `stopped` (`code` and `message`) why it stopped, with the
  problems found so far that no later part can clear. The last part, the one without
  `next_cursor`, computes every block over everything read in all parts and, for a
  project, `repos`: the whole-period blocks of both periods for each repository in scope
  or with values read. In either kind, `closed` lists only the Issues of the requested
  period that this part read, so all parts' lists together are the full one.
- **Cursor.** It holds the scope, the period and the place (repository, GraphQL page
  cursor and the last Issue's creation time and number, so no Issue counts twice), and the
  values read so far: by repository and day, each delivered Issue's lead time and
  `pending` time and the number of reopenings, which events were cut, the problems that
  stay, and the number of Issues read. A call with it may leave out the scope and period,
  and another one's is `CURSOR_INVALID`. This tool's cursor may have up to 16 KiB (the
  other tools' 1,024 characters). A checksum refuses a miscopied cursor
  (`CURSOR_INVALID`; start again); it is not a signature, as editing the values changes
  only the user's own report of data they can read. Nothing of it is kept.
- **Whole minutes.** Lead and `pending` times are rounded to whole minutes before any
  median, in a single read as in one of many parts, so both give the same numbers.
- **Incomplete answers.** A block of the last part that is not complete names why, and its
  counts, medians and share value cover what was read; nothing is estimated.
- **Incomplete codes.** `SUBREQUESTS_LIMITED`, `PAGE_CAP`, `RATE_LIMITED` and
  `GITHUB_UNAVAILABLE` stop a part, with a cursor; only an intermediate part names them.
  `ISSUE_EVENTS_CAPPED` (an Issue has over 100 label or reopen events), `LISTING_CAPPED`
  (the repository listing was cut) and `NOT_FOUND` (a repository went away) travel in the
  cursor and stay on the last part's blocks. `CURSOR_CAPPED`: the values read would make
  the cursor pass 16 KiB, so the call answers a last part over what was read, with no
  `next_cursor`; nothing is cut from the values.
- **Refusals.** `INVALID_ARGUMENT`, `NOT_INSTALLED`, `NOT_FOUND`, `PROJECT_UNKNOWN`
  (its message as under **`org`** above), `CURSOR_INVALID` and `TRY_AGAIN`. A refused
  token is `401`.
- **Nothing is stored** (R2.12).

**Flow.** A client reads the metadata, then identifies itself by a Client ID Metadata
Document (its `client_id` is the document's `https` URL) or by dynamic registration. The
user sees Nibfin's consent page, which names the client and where it sends them back,
then authorizes the Nibfin App on GitHub, and returns to the client with a code. Every
client is public and must use PKCE S256.

**Redirects.** A redirect is `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`. It
must be one the client declared, character for character, except that an `http` loopback
redirect matches on any port (RFC 8252 section 7.3): native clients such as Claude Code
listen on a free port and declare none.

**Tokens and grants.** An authorization code lasts 10 minutes, an access token 1 hour,
and a refresh token works once, until GitHub's refresh token ends. Each sign-in is one
grant, kept in the Durable Object `mcp-user:<GitHub user id>` of the class
`NibfinQueue`: the client and its redirect, the SHA-256 of its code or tokens, and the
user's GitHub tokens, encrypted so that only a request with that grant's MCP token and
the Worker's grant key can read them (R2.12). The Worker refreshes the GitHub token when
it is about to end or GitHub refuses it.

A grant is deleted (R2.14):

- on sign-out: `POST /oauth/revoke` with its access or refresh token;
- when its GitHub token cannot be refreshed;
- when the user revokes the App, which deletes all of their grants.

Expired grants are removed at the user's next sign-in or token change.

**Setting up a deployment** (the Owner, by hand): on both Nibfin Apps, register
`<the Worker's origin>/oauth/callback` as a callback URL and create a client secret; set
`NIBFIN_APP_CLIENT_SECRET` and `NIBFIN_MCP_GRANT_KEY` in staging and production (see
"Deploying"). For the preview Worker, also register
`<the preview Worker's origin>/oauth/callback` as a callback URL on the production App,
and give it the five required settings of "Settings" with production's values. The webhook
secret is among them only because every route requires it: the App's webhook still goes to
production only.

## Cloudflare quota

When a daily limit of the Free plan for Durable Objects is used up, Cloudflare fails
further calls of that kind. Such a request is answered, with a `Retry-After` header of the
seconds until the reset:

```json
{
  "code": "CLOUDFLARE_QUOTA_EXCEEDED",
  "message": "Cloudflare's daily free limit is used up; it starts anew at 2026-12-11T00:00:00.000Z",
  "quota": "durable_objects",
  "reset_at": "2026-12-11T00:00:00.000Z"
}
```

with status `503`. The entry bounds its wait for an installation's object (45 s, under
`gh nibfin`'s 60 s timeout). An object that gives no answer in time is answered with this
quota answer when this Worker instance has seen it and its `reset_at` is still ahead, and
otherwise with `503 INSTALLATION_NO_ANSWER`. `reset_at` is the next 00:00 UTC, when Cloudflare documents that the
daily free limits reset. Hosts and `gh nibfin` get this code on every endpoint,
`/installations` included; `/live` still answers `{build}`. The MCP and OAuth routes say it
in their own forms, with the same message: `/mcp` as a JSON-RPC error whose `data` has
`code` and `reset_at` (HTTP `200` for a request, `503` otherwise); `/oauth/token`,
`/oauth/register` and `/oauth/revoke` as `503 {error: "temporarily_unavailable",
error_description}` with `Retry-After`; and the sign-in pages as text. Cloudflare documents no text
for the error, so it is recognized by the reported one (`Exceeded allowed rows read in
Durable Objects free tier.`); any other error stays `500 WORKER_FAILED`.

**The Workers request limit** (100,000 requests a day on the Free plan, reset at midnight
UTC) is refused by Cloudflare before the Worker runs, so the Worker cannot answer with its
code. Cloudflare documents that it then returns
[error 1027](https://developers.cloudflare.com/workers/platform/limits/), "Worker
exceeded free tier daily request limit", and that its 1xxx errors appear in the HTML body
of the response. A route set to fail open bypasses the Worker instead; fail closed returns
the 1027 page. The HTTP status of that response, and which of the two a `workers.dev`
address does, are not documented. A client therefore recognizes this case by an answer that
is not the Worker's JSON and names error 1027.

## Host commands

The owner of a host can send it four fixed commands from MCP (R14.15): `upgrade`,
`jobs`, `remove_provider` and `serve_installation`, each with `mode` `plan` or `apply`.
The `value` is `null`, 1 to 64 or `"auto"`, one of the providers the host declared, or
an installation id, in that order; anything else is `400 COMMAND_INVALID`.

**Who may command.** Only the host's own user, on a host connected with a runner (see
"Host messages"). A host of another user, one registered with a code (its machine is its
operator's, R5.99), an offline one and one without a runner are answered
`200 {state: "run_on_host", reason, command}`, and nothing is stored or sent:

| Command | Reply |
| --- | --- |
| `upgrade` | `gh extension upgrade nibfin && gh nibfin upgrade` |
| `jobs` | `gh nibfin station add <provider> --jobs <N\|auto>` |
| `remove_provider` | `gh nibfin station remove <provider>` |
| `serve_installation` | run `gh nibfin init` in a repository of installation `<n>` on that host |

**The record** holds the command, the value, the mode, the host and its user, when it
was issued and ended, its stored state (`pending`, `done` or `failed`) and the result. It
also holds `reportsStarts`, set when every socket the command went to declared `starts`;
`startedAt`, when the host's runner started it; and `freeSince`, when the host last
finished another command while this one was waiting for its pickup. It is
kept 24 hours (R2.12): each command request and revoke first removes older ones, which
it finds by when they were issued (`command-index.ts`), and removing the installation
removes all. Only its issuer reads it. A command that did not
reach the host stays `pending` and is not sent again.

**The pickup** the host posts as `{started_at}`, an RFC 3339 time, else
`400 COMMAND_START_INVALID`. The first report on a `pending` record stores it, limited to
the range from when the command was issued to now, so that a station with a wrong clock
still reports its pickup. A repeated report, and one after the result, change nothing.

**The result** the host posts is a JSON object of at most 64 KiB with a string `state`,
else `400 COMMAND_RESULT_INVALID`. It makes a `pending` record `done`; a repeated post
changes nothing.

**The answer of `GET /commands/{id}`** does not repeat the stored state. Its `state` is
`pending` or `finished`; a finished command also has one `outcome` and the `result`. The
Worker derives them from the command, the mode and the runner's `result.state` each time
the record is read (`command-outcome.ts`):

| `result.state` | `mode` | `outcome` |
| --- | --- | --- |
| `done` | `apply` | `succeeded` |
| `done`, with a plan or the code `no_stations` | `plan` | `preview_ready` |
| `done`, with neither | `plan` | `failed` (there is no preview to confirm) |
| `refused`, `failed`, `auth_needed`, `login_needed` | any | the same word |
| `host_revoked` | any | `host_removed` |
| anything else | any | `failed` |

The plan is looked for in `result.output`, for `upgrade` in `result.output.upgrade`. It
is a `plan` object beside the code `confirmation_required` or beside a `result`. A
`preview_ready` answer also has `preview: {plan, next}`: the runner's plan unchanged
(none for `no_stations`) and what to do next. Only `remove_provider` and
`serve_installation` have a tool that takes a mode, so only for them `next` says to
apply with mode `apply`; for `upgrade` and `jobs` it says to call again with no mode.
From a `confirmation_required` preview the answer leaves out that `code` and `message`,
which ask for a CLI flag. Any other result, including its `command`, is answered as the
host posted it, and the stored record is not changed.

**An unfinished command** answers one `progress` with a `message` in plain words, worked
out each time it is read, as no timer marks it (R1.15). The first matching row decides:

| Case | `progress` |
| --- | --- |
| The record has `startedAt` | `running` |
| The record has no `reportsStarts` | `unknown` |
| Another pending command of the host has `startedAt` | `queued` |
| Less than 2 minutes since the later of `createdAt` and `freeSince` | `sent` |
| Another pending command of the host has no `reportsStarts` | `unknown` |
| Otherwise | `unanswered` |

So a command that waited behind another one is `unanswered` only 2 minutes after that one
ended. `unanswered` is not final: a later pickup or result is accepted. A station with
more than one connection that takes commands declares no start files
(`src/host/README.md`, "Commands from MCP"), so its commands read as `unknown` until
their pickup is reported. `picked_up_at` is answered whenever `startedAt` is stored, also
for a finished command.

**A revoked host's pending commands end.** When the host revoked its own key and the
command was removing its only declared provider with `apply`, it is `done` with
`{state: "host_revoked"}`: that revoke is the read-back (R5.32). Every other one is
`failed` with `{state: "failed", code: "HOST_REVOKED"}`, also such a removal when a user
or an admin revoked the host. A read answers `host_revoked` as the outcome
`host_removed`.

## Registration codes

An installation admin (the personal account, or an active admin of the organization) can
let a hosting operator register a host without a user token or any access to the
installation (R5.99).

- `POST /hosts/codes` answers a code once. Only its SHA-256 is stored. It works for one
  hour and for one registration. It may name repositories, below.
- The operator sends `POST /hosts {name, code}`. The host is recorded under the code's
  creator: `GET /hosts` shows that user's `user_id` and `login`, with `code: true`.
- A name that user already has registered, or that a job still points at, is
  `409 HOST_NAME_TAKEN`. Nothing changes and the code stays usable with another name.
- A code stays valid until it is spent or expires, also if its creator stops being an
  admin.

A host registered with a code that names no repository, as every code and host stored
before a code could name any, takes **only verification stages** (R5.102): `verify` jobs
with `verifyStage`, in its verification slots. It gets no agent, `route`, `finish` or
`verify` pass job, and its job count is not counted in the `shared` or `slots` of
`/status`; its verification slots are counted, it counts in the host numbers, and
`/status` lists the stage jobs running on it. It does not make anyone a first Assignee
the installation serves: only a registration does. Its key reaches only `GET /hosts/connect`, `DELETE /hosts/self`,
`POST /jobs/{id}/done`, `GET /jobs/{id}/proposal` (which answers its jobs with none) and
`POST /jobs/{id}/token`, the last only for its own running
stage jobs, with a narrowed token (above). It cannot wake jobs or read `/status`.

When the creator runs `POST /hosts` with their user token and the name of such a host, it
becomes the creator's own host with a new key, and the operator's key and sockets stop.

**Repositories.** `{"repos": ["<owner>/<name>"]}` in `POST /hosts/codes` makes the
station of the code a **station limited to repositories** (R5.99, R5.102).

- `repos` that is not a non-empty array of `owner/name` texts is `400 REPO_INVALID`. A
  repository the creator has not registered is `404 REPO_NOT_REGISTERED`, whether it
  exists or another user registered it. One the installation's repository list does not
  show, such as an old name, is `409 REPO_NOT_IN_INSTALLATION`. Names count once.
- The Worker keeps GitHub's id of each, for good: a changed list needs a new code. A
  delivery that gives a registered name another id updates the registrations, so another
  repository that takes an old name over is not served. A renamed repository is served
  again, under its new name, once registered under it.
- The station serves a repository while the creator has it registered and its id is in the
  list. It takes every kind of job of those, agent jobs included, and none of another.
  The job's user, also in its record, is the code's creator.
- While such a station is registered, offline ones included, the agent jobs and the
  `route`, `finish` and `verify` pass jobs of its repositories go only to such stations:
  they wait for one. Verification stages still go to every host that may take them. After
  the last such station of a repository is revoked, it is served as before.
- A first Assignee who did not register the repository is still not served.
- Its key additionally reaches `POST /jobs`, for its repositories only
  (`403 REPO_NOT_SERVED` for another, `404 REPO_NOT_REGISTERED` for one of them that
  nobody has registered), and `POST /jobs/{id}/limit`. It gets tokens and Proposals for
  its own jobs ("Tokens", "A job's Proposal"). It cannot read `/status` or take commands.
- Once the creator's registration of a repository is gone, the station gets no new job and
  no token for it. A job already running there can still be reported `done`.
- When the creator registers its name with a user token, it becomes their ordinary
  station: the old sockets stop counting at once, its unfinished jobs go back to their
  place, its list is removed and the queue moves on.

**A lost key.** A code is spent once, so when the answer with the key is lost, a retry is
`HOST_CODE_INVALID`. An admin revokes the host if `GET /hosts` shows it
(`DELETE /hosts/{user_id}/{name}`) and hands over a new code.

## Status jobs

`jobs` in `GET /status` lists the jobs in the queue (R5.43), so a reader can tell which
job waits, where a running job sits and why a queued job does not start beside an idle
slot. Every holder of a host key of the installation can read `/status`, except the key
of a host registered with a code, with or without repositories, and so can every user whose token reaches the
installation (see "Status with a user token").

**What each user sees** depends on the user of the asking host, or of the user token. The
installation's admin gets everything. Anyone else gets their own `hosts`, with `shared`, `providers`, `slots`
and `verification` counted over those, the `jobs` and `diagnostics` of the repositories they registered, `queued`
and `running` counting the listed jobs, and the `records` of what their own hosts ran
(R5.60). A job that ran on a station limited to repositories is recorded for the code's
creator, so a first Assignee who is another user does not see its record. The reasons are decided over the whole queue, so they are the same for every
reader. For an organization the Worker reads the admin role as the App, with a token that
may only read members (`GET /orgs/{org}/memberships/{username}`) for a host key; when
that fails, it answers as for a member and logs `ADMIN_UNREADABLE`.

```json
{
  "jobs": [
    { "repo": "acme/app", "issue": 5, "stage": "deliver", "state": "running",
      "host": "laptop", "online": false, "waiting": "HOST_OFFLINE" },
    { "repo": "acme/app", "issue": 5, "stage": "route", "state": "queued",
      "waiting": "EARLIER_JOB" },
    { "repo": "acme/app", "issue": 6, "stage": "shape", "state": "running",
      "host": "desktop", "online": true },
    { "repo": "acme/app", "sha": "<commit>", "stage": "route", "state": "queued",
      "waiting": "NO_HOST" },
    { "repo": "acme/app", "issue": 7, "stage": "deliver", "state": "queued",
      "station": "desktop", "waiting": "STATION_FULL" }
  ]
}
```

- `jobs` is always present, and `[]` when the queue is empty. When it is absent, the
  Worker is older than this field.
- It holds every job the reader may see once, queued and running together, in arrival
  order. A job that was
  taken back is at its original place. The items with `state: "queued"` number `queued`
  and those with `state: "running"` number `running`.
- Each item has `repo` (`owner/name`), either `issue` (its number) or `sha` (the commit),
  `stage`, and `state` (`queued` or `running`). A `verify` item, and its record, has
  neither `issue` nor `sha`.
- `host` (the host's name) and `online` are present exactly when `state` is `running`.
  `online` agrees with `hosts` of the same answer.
- `station` (the station's name) is present exactly with `STATION_FULL`.
- `waiting` is present for every queued job, and for a running job whose host is
  offline. It is absent for a running job whose host is online. A connected station names
  in `hello` the jobs that wait on it for a place, and those are listed as queued with
  `STATION_FULL`. A station of an earlier version names none, and the Worker does not
  know whether it has begun a job, so such a job is listed as running. So is a job just
  sent, until the station's next `hello`.

| `waiting` | Meaning |
| --- | --- |
| `EARLIER_JOB` | Another job of the same Issue, commit or verification line is running or is ahead in the queue. That job's own item says what it waits for. |
| `NO_HOST` | No host that may run the job is connected. This includes a job of a repository that only its stations limited to repositories may run while none is connected, a job taken back from an offline host that waits for a host of the same user, and a job without an Assignee, or a verification stage, while no user of its repository has a host connected. |
| `NO_FREE_SLOT` | Stations that may run it are connected, but none has room for another job. This includes stations whose number of concurrent jobs is 0. `route`, `finish` and a `verify` pass take no place and never have it; a verification stage job has it while no station has a free verification place. |
| `STATION_FULL` | The job was sent to the station named in `station`, which has no free place for it now; it starts there by itself when a place becomes free. A verification stage job can have it too, and a job held back only by the station's limit for this installation. |
| `HOST_OFFLINE` | The job was started on a host that is now offline. It waits for that host, or to be taken back by the first event after its repository's offline limit. |
| `INSTALLATION_SUSPENDED` | The installation is suspended, so no job starts. Every queued job has it, before any other reason, except one with `STATION_FULL`, which was already sent. |
| `NEXT_EVENT` | Nothing blocks the job. It starts with the next event the Worker handles that moves the queue on. This is rare, for example after an interrupted request. |

A code never changes its meaning. A later version may add codes, so a reader shows an
unknown one as it is.

The codes but `STATION_FULL` are decided by the walk over the queue that starts jobs
(see "Queue"), so they cannot disagree with it. `STATION_FULL` comes from the station and
changes only what is shown: for dispatch the job is still started. It holds its place,
later jobs of its Issue have `EARLIER_JOB`, and it can be taken back while its station is
offline, when it is listed as before, with `HOST_OFFLINE`. A running job has `HOST_OFFLINE` or no reason. For a queued
job of an installation that is not suspended, the first that holds, in this order, is its reason: `EARLIER_JOB` (also when no host
is connected), `NO_HOST`, `NO_FREE_SLOT`, and otherwise `NEXT_EVENT`.

Reading `/status` starts, takes back, merges, reorders and removes no job, and calls
GitHub for none of the items. A job past the offline limit therefore stays `running` with
`HOST_OFFLINE` until the next event (see "Offline hosts"). It does start reads of
repositories' settings in the background, without waiting for them (see "Offline
limit"). A held back job whose host is connected is listed as running, with no
`waiting`, unless its station says that it waits for a place.

### Status with a user token

`GET /status` also takes a user token (R14.17), for a reader that holds no host key. A
bearer starting with `ghu_` takes this route, and any other bearer is taken for a host
key. The token is checked as for the other user-token endpoints (see "Credentials").

- The answer has the same shape as with a host key, and "What each user sees" applies to
  the token's user. A user with no host and no registration gets empty lists.
- The admin check is the one of `GET /hosts`, with the user token
  (`GET /user/memberships/orgs/{org}`). Its failure is returned and not answered with the
  member's view: `403 ORG_MEMBERSHIP_UNREADABLE`, or `502 GITHUB_UNAVAILABLE`.

## Webhooks

Only the events and actions of `subscribedEvents` (`events.ts`) are handled:
`issues` (`opened`, `reopened`, `closed`, `assigned`, `unassigned`, `labeled`,
`unlabeled`), `pull_request_review` (`submitted`), `workflow_run` and `check_suite`
(`completed`), `status` and `push`. `issues.status_changed` and `ping` are ignored: they
wake nothing. `installation` (`deleted`, `suspend`, `unsuspend`) and
`installation_repositories` (`removed`) wake nothing either: they remove or stop what is
described in "Removal", and their other actions are ignored. `github_app_authorization`
(`revoked`), which GitHub always sends and which names no installation, deletes every MCP
grant of its sender and is answered `200 {state: "revoked"}`. A job keeps its Issue's
title from a delivery about that Issue or from Core's `POST /jobs` wake, which sends it
with every agent stage; the latest one wins, and a wake without one keeps it. Hosts and
`/status` never get it. For a wake, the repository must be registered. The
payload rules are `wakeTargetOf`'s (`src/route/wake-target.ts`): an Issue, the
Issue of a `nibfin/issue-<n>[-cd-<k>]` branch, a commit, or the repository's
verification line (a `workflow_run` of a `workflow_dispatch` on the default branch).
A verification wake becomes a `verify` job; every other wake becomes a `route` job.

The job's `assignee` has three states:

- a user id: an `issues` payload's first Assignee. That user must have registered the
  repository, the account of a personal installation included, or the event is ignored
  as `ASSIGNEE_NOT_SERVED` and nothing is queued (R4.20, R4.22);
- `null`: an `issues` payload with no Assignee. The job is queued so the route reports
  the missing Assignee (R3.32);
- absent: any other wake. The route on the host reads the first Assignee.

The event sender goes in `writers`; the route checks their write permission (R3.56).
A wake without a sender (a commit or a check) is `unconditional`.

## Verification slots

A host's `hello` may declare `"verification": <0 to 64>`, its verification slots
(R5.94); without it the host has none, so a host of an earlier version gets no stage
job. Any other value closes the socket like invalid `slots`. `/status` counts
them apart from `shared` and `slots`, as `verification: {total, busy}` over every
connected host, hosted, limited to repositories and `verifyOnly` ones included, and each host of `/status` has its own count as
`verification`. While a stage job waits on a host ("Job counts"), that host's count is no
higher than the stages running there.

## Job counts

A host runs a number of agent jobs at once that all its providers share (R5.79).
`/status` and `/live` count it over the connected hosts that take agent jobs, stations
limited to repositories included:

- `shared`: `{total, busy}`, the sum of the hosts' counts and the agent jobs running
  on them. `busy` can be above `total` after a host lowers its count.
- `providers`: `{"<provider>": {busy}}`, the running agent jobs of each provider.
- Each host of `/status` has its own `shared: {total, busy}`. `total` is 0 while it
  is offline or takes only verification stages. Its `busy` outside `shared` counts
  every job on it, light jobs and verification stages included.

`slots` (`{"<provider>": {total, busy}}` at the top, `{"<provider>": <n>}` for each
host) is the older, per-provider form of these counts. For a host that sends an old
`hello` it holds the declared numbers, as before. For a host that sends `station` it
repeats the shared count under each of its providers, so adding its providers up
over-counts. It is answered until the Nibfin release after the switch to the shared App
(R5.105); readers use `shared` and `providers`, which replace it.

A job that waits on its station for a place (`STATION_FULL`, see "Status jobs") is
counted as queued: it is in no busy count, the host's own `busy` included. The count a
station declares includes its waiting jobs, so while an agent job waits on it, its
`total` is the smaller of that count and the agent jobs running there, and no place
looks free; the per-provider `slots` are capped the same way. Verification places follow
the same rule by themselves. These totals are worked out over all of the installation's
jobs, so they are the same for every reader.

**The station as a whole.** A station can serve several installations with one job
limit. Each installation is told only the places its own jobs use plus those still free,
so adding up two installations counts the free places twice. Each connected host of
`/status` therefore also has:

- `jobLimit`: the station's whole job limit, over all installations it serves.
- `sharesPlaces`: whether it serves more than one installation.

Both are absent when the station is offline or has not sent them (a station of an earlier
release). Neither names another account, says how many there are or says anything about
their jobs. `shared` keeps its meaning.

**Counting a shared station once.** Entries with the same `name` and `login` are the
same station. Add up their `shared.busy` over the accounts and take `jobLimit` once;
never add up their `shared.total`. For example, a station with 5 places that runs 3 jobs
for one account and 1 for another is shown as 3 of 4 busy to the first and 1 of 2 to the
second, both with `jobLimit: 5` and `sharesPlaces: true`: it runs 4 jobs of 5, not 4
of 6. The numbers have limits:

- `jobLimit` covers agent jobs only, and is the whole station's limit even where this
  account gets no agent job or fewer places.
- `jobLimit` less the busy jobs of the accounts that were read is not a promise of free
  places: an account may be unread or have a limit of its own. Jobs that the same
  installation runs through another Worker are not in this Worker's answer either, also
  when `sharesPlaces` is `false`.
- Busy jobs can briefly add up to more than the limit, because accounts are read one
  after the other, or while jobs finish after the limit was lowered.

## Queue

- A job's subject is its repository and Issue, its repository and commit, or its
  repository's verification line, so a repository runs one `verify` job at a time
  (R5.94).
- A wake merges into the queued (not started) job with the same subject and stage
  (R4.36), and only when both are passes or both run the same verification stage of the
  same commit: writers are unioned, `unconditional` is ORed, the later `reason` wins, and
  the later known `assignee` (a user or `null`) wins; a wake that does not know it
  keeps the job's. The job keeps its place.
- Only the oldest queued job of a subject starts, and only while none of the subject
  runs (R4.25, R4.57). Jobs of different subjects pass each other.
- A `verify` job with `verifyStage` takes a free verification slot of a connected host
  whose user registered its repository, or of a host registered with a code that names no
  repository, a job taken back included (R5.96), or of a station limited to repositories
  that serves it, and never one of the shared job count. A host of a user who only uses
  other repositories never gets it. Hosts whose `hello` says
  `verifyOnly` take these jobs too.
- `route`, `finish` and a `verify` pass are light: they start on any eligible connected host and take
  no slot (R5.70).
- Other stages are agent jobs. One starts on the first eligible host that runs fewer
  agent jobs, all providers together, than its shared count (R5.79). It takes the
  provider of that host with fewer running agent jobs, ties by the host's order
  (R4.19), and the job carries that `provider`.
- A station limited to repositories ("Registration codes") runs every kind of job of the
  repositories it serves, whoever the `assignee` is, and none of another; with
  `verifyOnly` in its `hello`, only verification stages. While such a station is
  registered, connected or not, every job of its repositories but a verification stage
  runs only on such stations; the rules below then do not apply to it.
- Otherwise a job with a known `assignee` runs only on that user's hosts. A job taken back
  without one runs only on the hosts of the user whose host ran it, unless that was a
  station limited to repositories. Any other job
  runs on a host of a user who registered its repository. None of these jobs, a `verify`
  pass included, runs on
  a host registered with a code that names no repository or on one whose `hello` says
  `verifyOnly`.
- A job is marked started before it is sent. It leaves the queue only on `done`. A
  closed socket frees nothing at once (R4.23); the host's next `hello` within the
  offline limit sends each of its started jobs again, once (R4.56): at once, or after a
  read of the job's repository when the limit is not known ("Offline limit"). With no
  host online everything waits, in order.
- A host is connected, for dispatch and `/status` alike, while it has an open
  socket that said `hello` and is not silent (see "Sign of life"). A host that vanished
  without closing its socket gets no new job once it is silent; its registration and
  key stay, and its started jobs stay with it until they are taken back.
- `done` keeps a record (repository, Issue or commit, stage, host, start, end,
  result) for 24 hours (R4.58). An older record is never answered. It is kept only until
  its day is counted or dropped (see "Usage counts"): at the installation's first request
  after the day ends, or, when the count cannot be written, at the first request more than
  48 hours after the day started. After that each `done` and `/status` looks at the
  oldest 8 entries and removes their old records. Records are stored in chunks of up to 64
  records of one UTC day (`record-chunks.ts`), so that a read costs a row for each chunk;
  each record is still removed on its own once it is past 24 hours and its day is
  counted, and a chunk that loses some is written again without them. A record that an
  earlier build stored on its own is read and removed the same way.

A host that serves several installations is told when a job waits for one of its places,
so that it can give them in turn ("Host messages"). A queued job waits in that sense
when only a free place is missing: it is the oldest of its subject, none of the subject
runs, and every host that may run it is full. It marks each of those hosts. Light jobs
never do. A job that could start already is not announced: after a registration or a
released job, which start nothing by themselves, it starts with the next event that
moves the queue. Nor is a kind announced to a host while a job of that kind started on it
is held back ("Offline hosts"), because the host may not count it. While the installation
is suspended nothing waits.

## Stopped verification stages

A `verify` job that runs one stage of the verification line on a host carries
`verifyStage: {stage, target}`. A job without it is a pass over the line and is never
stopped. A pass asks for such a job with `POST /jobs`, where `stage` is `test` or
`e2e` and `target` a 40-hex commit; the job message carries the field to the host.

When the host's `done` takes such a job out of the queue, the same storage write keeps
its record and queues one `verify` pass for the repository, or merges it into the queued
one. The pass reads the result the host wrote on GitHub and moves the round on.

A push to the default branch of a registered repository stops each of its started jobs
whose `verifyStage` is not `deploy` and whose `target` is not the push's `after`
(R3.64). This happens before the take-back, in one storage write for all of them:

- the job leaves the queue, and its record has the result `JOB_STOPPED` (R4.58);
- a stop notice waits for its host, and `{"type":"stop","id"}` goes to it now if it is
  connected, otherwise with its next `hello`; the host's `done` clears the notice;
- one `verify` pass for the repository is queued, or merged into the queued one.

The same write removes the queued stage jobs of an older commit. They never ran, so
they get no record or stop notice; each is logged as `JOB_DROPPED`.

The Worker cannot order pushes, so an older push that arrives late can stop a stage of
the newest head. `route --sha` wakes nothing for that older commit; the pass queued
with the stop reads the head from GitHub and goes on from there.

## Stage limits

Each stage of the verification line has a limit (R3.79, `src/verify/README.md`). No timer,
alarm or poll exists (R1.15): the Worker checks while it handles a webhook (after the
stops of a push), `POST /jobs`, `done` or a host's `hello`, before the take-back. Token
requests and `/status` do not check.

- **Stage job.** A started job whose `verifyStage.timeoutMinutes` have passed since its
  start is stopped like an interrupted one, with the result `JOB_TIMED_OUT`, and the
  queued pass has the reason `timed-out:<stage>:<short sha>:<job id>`. `done` leaves out
  the job it reports. A job without the field, from an older Core or host, has no limit.
- **Workflow stage.** The Worker keeps one entry per repository with what the last
  `POST /jobs/{id}/limit` said. Once its time has passed, one write queues or merges a
  `verify` pass and moves the time on by the same minutes, so a pass that fails is
  repeated by a later event. A pass job that ends with `success` without having set the
  entry removes it, and so does a check for a repository that is no longer registered.
  A pass job that ends with `APP_NOT_INSTALLED`, as one for the old name of a renamed
  repository does, removes it too, also one it set itself: no pass can work there. A later
  commit or workflow result starts the line as before. A pass that ends with any other
  failure keeps the entry.

## Offline hosts

A started job whose host has been offline longer than its repository's **offline limit**
is taken back (R4.23, R4.56). The limit is 60 minutes unless the repository sets another
(see "Offline limit").

**Since when.** A host is offline while it has no counted socket. The Worker records
the time on each of its started jobs:

- when a socket closes or fails (`webSocketClose`, `webSocketError`): now, or the last
  sign of life when the socket was already silent;
- when it drops a silent socket, also while answering `/status`: the later
  of that socket's `hello` and last sign of life;
- otherwise, such as for a job that was already waiting when this version was
  deployed: when it first handles one of the events below and finds the host offline.

A recorded time does not move. The host's next `hello` ends the period, so a later
disconnection counts from its own start. Only one uninterrupted period counts: periods
are never added up.

**Where it is checked.** No timer, alarm or poll exists (R1.15, R4.63). The limit is
checked first while the Worker handles a webhook (ignored ones included), `POST /jobs`,
`done`, a token request or a host's `hello`, with the limits it knows at that moment.
Where a limit is not known, the event is answered without waiting, the repository is read
in the background, and the check runs again as soon as that read ends. A token request
starts no read; the next other event does. `/status` and a revoke take nothing
back. With no event at all, a job stays with its offline host until the next one. A host
whose own reconnect is the first event after the limit loses the job too.

**Held back at a reconnect.** When a host's `hello` ends a period of more than a minute
(the smallest limit) and the job's limit is not known, the job keeps that period and is
**held back**: it is not sent yet. The repositories of this host's held back jobs are
read before any other, and each job is settled as soon as its own repository's read ends:

- past the limit, it is taken back, and the old host is told to stop it;
- within the limit, it is sent once, on the host's socket that counts then;
- when the read fails or no longer fits in the event's requests, the limit counts as
  still not known: a connected host gets the job and continues it, even if it was away
  longer. For a host that is offline again by then, the job keeps the period, and the
  host's next `hello` or a later event judges the longest period.

A second `hello` before the read ends starts its own read, which replaces the first. A
`hello` also replaces a read that `PUT` or `GET /status` has under way, since such a
read settles no job. If the background work of a `hello` ends without settling a job (an
interrupted event), the next webhook, `POST /jobs`, `done` or `hello` does: at once
when the limit is known, otherwise after reading the repository. While another read is
under way, which includes an interrupted one for 3 minutes, only a `hello` of the job's
own host reads again. Until a held back job is taken back, its token requests and its
`done` work as usual.

**Taking back.** The job returns to its original place in the queue under a **new id**,
so nothing of the old run can be mistaken for the next one, and counts as stopped for
the one-Writer rule (R3.44). The normal rules then start it on a connected host of the
same user, never of another one, unless a later wake names another first Assignee
(R4.24). A job taken back from a station limited to repositories is bound to no user: it
goes to such a station of its repository, or, once none is registered, by the ordinary
rules. The old host is an ordinary host of that user again once it reconnects and
may get the job under its new id. When the same subject and stage is already queued,
the two merge into one job at the earlier place (R4.36). The Worker logs
`JOB_TAKEN_BACK {id, as, stage}`.

With a limit below 60 minutes, another host can get the job while the old host still holds
a valid installation token.

**The old run** (R4.62). A token request for the old id is `403 JOB_NOT_YOURS`, also
when the job is taken back while the token is being minted. A `done` for it answers
`done` and changes neither the queue nor the records. The Worker stores a stop notice
for the old host, sends it at once when that host is connected, and with every `hello` of
that host, before any job, until
the host sends `done` for the old id or is revoked. A notice does not expire. A host
that reaches GitHub but not the Worker can still use a token it already holds until
that token expires, at most an hour.

Other versions:

- A host from before the stop notice ignores it and keeps its link. Its old run gets no
  token and its `done` is discarded, which also removes the notice.
- A Worker from before the offline limit sends no stop. A Worker rolled back to it
  ignores the stored notices and offline times.
- A Worker from before the offline limit setting ignores what is kept of the reads and a
  held back job's period, and sends that job at the host's next `hello`.
- A Nibfin image from before the setting rejects `offlineRequeueMinutes` as an unknown
  key, so **upgrade the hosts before a repository uses it**.

## Offline limit

A repository sets its limit with `offlineRequeueMinutes` at the top level of its
`.nibfin/settings.json`: a whole number of minutes, 1 or more, with no upper bound (R7.14). The
Worker reads the file on the repository's **default branch** and looks at this key only,
so other mistakes in the file do not disable a valid value. A missing file, setting,
repository or App installation means 60 minutes. An invalid value, or a file that
cannot be used, means 60 minutes and a diagnostic.

**Reading.** The Worker reads the repository's installation with the App JWT, mints a
token that may only read Contents (`permissions: {contents: "read"}`) and reads `GET
/repos/{owner}/{repo}/contents/.nibfin/settings.json`. On a 404 it reads
`contents/.nibfin.json`, the old place, once with the same token: a 404 there too means
60 minutes, and anything else there means 60 minutes and `CONFIG_MOVED`; the old file's
content is never used (R7.2). One read makes at most 4 calls. The token is kept in memory
for one round of reads, reused for repositories of the same installation, and never
answered, stored or logged. An expected 404 is an answer; every other failure is retried
as usual (R4.37, R4.39), and each of these requests ends after 10 s. A failed read is
logged as `OFFLINE_LIMIT_READ_FAILED {repo, error}`; `error` is a code from the table
above.

**What is kept.** One record per repository: when it was last attempted and last read
successfully, and the minutes or problem code of that read; while an attempt runs, also
its id and whether its round only stores. No file content.

- The limit is **known** for 10 minutes from the start of a successful read, unless a
  push to the default branch came since. A change the Worker got no push for therefore
  applies to take-backs after at most 10 minutes.
- A `push` to the default branch (also one whose payload does not name that branch)
  outdates the record before anything is taken back, and a read of a registered
  repository starts at once. A read that was under way stores nothing.
- A failed read keeps the last result and takes nothing back.
- Unregistering a repository removes its record.

**When.** Only in the background of an event (`waitUntil`), so no webhook, host message
or answer waits for a read. A read is due when none of the repository is under way and:

- it has a held back job whose host is connected, and its limit is not known; or
- no attempt was made in the last minute (a push lifts this once), and either it has a
  job waiting for an offline host and its limit is not known, or it is registered and was
  never read, was pushed since, or was last read more than 60 minutes ago (which notices a
  missed push).

A webhook, `POST /jobs` or `done` starts a round of reads when a held back job needs one,
a job has waited more than a minute for its offline host and its repository is due, or the
push it brought makes a registered repository due. Every `hello` starts a round. `PUT`
and `GET /status` start a round that reads only the repository just registered and the
registered ones, those of jobs among them, and settles no job.

**Order and bounds.** One repository at a time: first those of the held back jobs of the
host that said `hello`, then of other held back jobs of connected hosts (both in arrival
order of the jobs), then the repository just pushed or registered, then the other due
ones, in turn from the repositories of waiting jobs, by the oldest attempt, successful or
not, and the registered ones, by how long they have been due. The registered ones are
read from the due index, at most 4 an event: a repository is due at once when it was never
read or was pushed since, 60 minutes after a successful read, and a minute after a failed
one. One event makes at most **24** requests for
these reads, retries included, and starts a read only while 16 are left, so it stays
within the Workers Free limit of 50 subrequests even if each were redirected once, and
beside the at most 24 of a `PUT /repos` request. The
rest waits for a later event; held back jobs that no longer fit are sent as after a failed
read. So repositories that cannot be read (for example of a suspended installation) delay
others by a bounded number of events: with `W` such repositories among the waiting jobs,
a healthy one is attempted after at most `W` webhooks, `POST /jobs` or `done` rounds,
and with `R` registered repositories each due one after at most about `R / 2` reads of
`/status`.

**Diagnostics.** `GET /status` answers `diagnostics` from the kept records, for every
registered repository the reader may see whose last successful read found a mistake, with or without a job
or an offline host. It does not wait for the reads it starts, so right after an upgrade
of the Worker it can still be empty. An entry goes away after a read of the corrected
file, which a push starts; no redeploy is needed. Whoever can read `/status` can read
it. This is the contract that `gh nibfin status` reads:

```json
{
  "diagnostics": [
    {
      "repo": "acme/app",
      "code": "OFFLINE_REQUEUE_INVALID",
      "message": "offlineRequeueMinutes in .nibfin/settings.json must be a whole number of minutes, 1 or more. The default of 60 minutes applies."
    }
  ]
}
```

- `diagnostics` is always present, and `[]` when there is nothing to report. When it is
  absent, the Worker is older than this field.
- There is at most one entry per registered repository. `repo` is the registered name,
  and entries are in the order of the repositories' names.
- `message` is one fixed English text per code, at most 200 characters. It says what to
  correct and that 60 minutes apply. It contains nothing from the file.

| `code` | Meaning |
| --- | --- |
| `OFFLINE_REQUEUE_INVALID` | The value is not a whole number of 1 or more. |
| `CONFIG_NOT_JSON` | `.nibfin/settings.json` is not valid JSON. |
| `CONFIG_NOT_OBJECT` | The file is JSON, but its top level is not an object. |
| `CONFIG_NOT_FILE` | `.nibfin/settings.json` is not a regular file in the repository. |
| `CONFIG_TOO_LARGE` | The file is larger than GitHub answers inline (1 MB). |
| `CONFIG_MOVED` | Only the old root `.nibfin.json` is there; move it to `.nibfin/settings.json`. |

A code never changes its meaning. A later version may add codes, so a reader shows the
`message` of an unknown one.

## Host messages

The host sends `{"type": "hello", "station": {"jobs": <n>, "providers": [...]}, "slots":
{"<provider>": <n>}, "alive": true, "waiting": true}` after connecting and after every
reconnect. `station.jobs` is the host's shared job count, an integer from 1 to 64, and
`station.providers` its 1 to 16 providers, each once, in the host's order. Provider
names match `^[a-z][a-z0-9-]{0,31}$`. An invalid `station` closes the socket like
invalid `slots`.

`slots` is still required: at most 16 providers, counts that are integers from 0 to 64.
A host that sends `station` gives its first provider the shared count and every other
provider 0, so that a Worker without `station` accepts the message and never sends more
jobs than the count. A `hello` without `station` is the old form: its shared count is
the sum of the numbers in `slots`, at most 64, and its providers are those with more
than 0, in the order sent. A connection that takes only verification stages needs no
`station`. The old form is accepted until the Nibfin release after the switch to the
shared App (R5.105); after it, the old form, `slots` in `hello` and the `slots` of
`/status` and `/live` can be removed.

`runner` is optional, `{"version": "<text>"}` with a version matching
`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`: the host has a runner for its owner's commands;
anything else closes the socket like invalid `slots`. It may also hold `"starts": true`:
the host reports when its runner starts a command, which a nibfin-host says only while one
of its connections takes commands; any other value of `starts` counts as absent.

`alive` is optional and says
that the host can send signs of life. `verification` is described in "Verification
slots". `verifyOnly` is optional and must be `true` when present: the host takes only
verification stages, as a nibfin-host does for a connection it serves as a hosting
operator; any other value closes the socket like invalid `slots`.

`waitingJobs` is optional: the ids of the jobs sent to this host on this installation
that wait on it for a place, left out when none does. The Worker keeps with the socket
the distinct ids in the form of its job ids, at most 128, and drops the rest; a value
that is no list counts as no report, and never closes the socket. An id counts only for a
job started on that host. It affects only what is shown ("Status jobs"): it frees no
place, starts no job and changes no token. A Worker of an earlier version ignores it.

`whole` is optional: `{"jobs": <n>, "shared": <boolean>}`, the station's whole job limit,
an integer from 0 to 64, and whether it serves more than one installation. Anything else
counts as not sent and never closes the socket, and a later `hello` without it clears
it. It changes only what is shown ("Job counts"): it frees no place and starts no job. A
Worker of an earlier version ignores it.

A host sends `hello` again on the same socket when the count it has for this Worker
changes, as when it shares them with other Workers, or when its waiting jobs change. Each `hello` replaces what the last
one declared and is otherwise handled like the first: stops and started jobs are sent
again, which the host ignores for what it already has, and a read round of the offline
limits starts, which still reads a repository only when it is due ("Offline limit").
`hello` closes the host's other sockets (code
4000). Any message other than `hello` and the sign of life closes the socket (1008); a
revoked or replaced key closes it with 4001, a silent socket with 4002.

After each valid `hello` of a station limited to repositories, before any stop or job,
the Worker sends `{"type": "station", "agentJobs": true}`: the station may run agent
jobs, so it may send `hello` again without `verifyOnly` and with its job count. No other
host gets this message, and a host that does not know it ignores it.

The Worker sends `{"type": "job", id, repo, issue | sha, stage, reason?, provider?,
assignee?, writers, unconditional}`; a `verify` job has neither `issue` nor `sha`. The host answers with `POST /jobs/{id}/done`.

`waiting` is optional; only `true` says that the host takes notices of waiting jobs. To
such a host the Worker sends `{"type": "waiting", "agent": <boolean>, "verification":
<boolean>}`: whether a job of this installation waits for one of its agent or
verification places ("Queue"). It carries the whole state for that host and nothing about
the jobs. Every `hello` is answered with it, both `false` included. After that it is sent
only when it differs from the last one sent on the socket: after the job messages of an
event that moves the queue, and after a registration change or a released job.

A host of an earlier version sends no `waiting` and gets no notice. A newer host sends
no new kind of message, so a Worker of an earlier version ignores the field and sends
nothing. A socket whose `hello` was taken by such Worker code is sent notices by newer
code, which cannot tell whether its host takes them; an older host ignores them.

The Worker sends `{"type": "command", id, command, value, mode}` only to a host that
declared a runner (see "Host commands"). The host answers with `POST
/hosts/commands/{id}/done`, and before that with `POST /hosts/commands/{id}/started` when
its runner reports that it started the command.

The Worker sends `{"type": "stop", "id": "<job id>"}` for a job it took back from the
host (see "Offline hosts"). The host stops that run and acknowledges with `POST
/jobs/{id}/done`. Receiving it again is harmless.

### Sign of life

Cloudflare answers protocol pings without telling the Worker, so a host proves that it
is alive with a text message, exactly `{"type":"alive"}` (`alive.ts`):

1. The Worker answers a `hello` that has `"alive": true` with that text once. This is
   its offer to take the signs.
2. The host sends the text at once and then every 25 s. Cloudflare answers each with the
   same text (`setWebSocketAutoResponse`) and keeps the time, without waking the object.

The Worker counts such a host as connected until **100 s** after its last sign, or after
its `hello` while no sign has come. It checks this only when it handles a request or an
event that needs the connected hosts; no timer or alarm does. A socket found silent
stops counting for good and is closed with 4002 (`HOST_SILENT`, also logged with the host
id), so a host that is alive after all dials again and its `hello` moves the queue on.

Other versions:

- A socket whose `hello` was taken by Worker code from before the sign of life has no
  known age. It is closed once with 4002, and a live host dials again.
- A host from before the sign of life sends no `alive`, gets no offer and counts as
  connected until its socket closes. The limit holds only once the host is updated too.
- A Worker from before the sign of life makes no offer, so a newer host sends it no sign.
