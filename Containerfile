# Nibfin job image: the Core CLI with the tools that Nibfin jobs run.
# Built and published by .github/workflows/image.yml; hosts never build it.

# The nibfin-core commit the image is built from, read from the checkout's .git in the
# build context. Only the commit string leaves this stage, so .git never reaches the
# image; the build fails unless HEAD resolves to a full 40-hex commit.
FROM node:26-bookworm-slim AS commit
RUN apt-get update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY .git ./.git
RUN commit="$(git -c safe.directory=/src rev-parse --verify HEAD)" \
  && printf '%s' "$commit" | grep -Eqx '[0-9a-f]{40}' \
  && printf '%s\n' "$commit" > /commit

FROM node:26-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
# npm's own fetch timeout does not bound the whole command, so each step that downloads
# from the npm registry runs through retry-step.sh, mounted for that step only: 4
# attempts of at most 300 s each, waiting 1, 2 and 4 s, and a final error that names the
# step. An attempt at the limit is ended with KILL, so no process that ignores TERM keeps
# running. npm ci needs no cleanup before a retry: it removes node_modules itself.
RUN --mount=type=bind,source=.github/scripts/retry-step.sh,target=/tmp/retry-step.sh \
  sh /tmp/retry-step.sh 300 "npm ci" npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY skills ./skills
# The Nibfin Worker bundled by the pinned wrangler (no Cloudflare login is needed for a
# dry run of the config's top level), with its config pointing at the bundle; the
# Owner's release flow deploys the two with .github/scripts/deploy-worker.sh. The bundle
# answers the build commit on /live (the define inserts it as a JS string literal) and
# build.json records the same commit for that script to check; the build fails unless
# both hold it. The bundle also carries, in base64, the Scope and Shape skills of that
# checkout for the MCP tool scope_guide; the build fails unless it holds both.
COPY --from=commit /commit /tmp/nibfin-commit
RUN commit="$(cat /tmp/nibfin-commit)" \
  && printf '%s' "$commit" | grep -Eqx '[0-9a-f]{40}' \
  && scope="$(base64 -w0 skills/scope/SKILL.md)" \
  && shape="$(base64 -w0 skills/shape/SKILL.md)" \
  && npm run build \
  && WRANGLER_SEND_METRICS=false node_modules/.bin/wrangler deploy --dry-run --env="" \
    --config src/worker/wrangler.jsonc --outdir /src/worker-dist \
    --define "NIBFIN_BUILD:\"$commit\"" \
    --define "NIBFIN_SCOPE_SKILL:\"$scope\"" \
    --define "NIBFIN_SHAPE_SKILL:\"$shape\"" \
  && sed 's/"main": "index.ts"/"main": "index.js"/' src/worker/wrangler.jsonc \
    > /src/worker-dist/wrangler.jsonc \
  && grep -q '"main": "index.js"' /src/worker-dist/wrangler.jsonc \
  && test -f /src/worker-dist/index.js \
  && grep -qF "\"$commit\"" /src/worker-dist/index.js \
  && grep -qF "$scope" /src/worker-dist/index.js \
  && grep -qF "$shape" /src/worker-dist/index.js \
  && printf '{"build": "%s"}\n' "$commit" > /src/worker-dist/build.json \
  && test "$(node -p 'require("/src/worker-dist/build.json").build')" = "$commit" \
  && rm -f /src/worker-dist/README.md \
  && npm prune --omit=dev

# The remote files the image needs, downloaded apart so curl and the podman archive stay
# out of the image: the static podman-remote client of containers/podman's release
# PODMAN_VERSION, checked against that release's shasums, and the signing keyring of the
# GitHub CLI apt repository. BuildKit's ADD <url> tries once, so one failed fetch of a
# public file would fail the whole image build; fetch retries each file 3 times (4
# attempts, waiting about 1, 2 and 4 s) on any error, HTTP error statuses included, and
# when every attempt fails it names the URL, the last HTTP status and curl's exit code.
FROM node:26-bookworm-slim AS downloads
ARG PODMAN_VERSION=v6.2.1
ARG TARGETARCH
RUN apt-get -o Acquire::Retries=3 update \
  && apt-get -o Acquire::Retries=3 install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
RUN fetch() { \
    status="$(curl --fail --location --silent --show-error --retry 3 --retry-all-errors \
      --write-out "%{http_code}" --output "$2" "$1")" && return 0; \
    code=$?; \
    echo "download failed after 4 attempts: $1 (last HTTP status ${status:-none}," \
      "curl exit $code)" >&2; \
    return 1; \
  } \
  && release="https://github.com/containers/podman/releases/download/${PODMAN_VERSION}" \
  && archive="podman-remote-static-linux_${TARGETARCH}.tar.gz" \
  && mkdir /tmp/podman && cd /tmp/podman \
  && fetch "${release}/shasums" shasums \
  && fetch "${release}/${archive}" "${archive}" \
  && grep " ${archive}$" shasums | sha256sum --check --strict - \
  && tar -xzf "${archive}" \
  && install -m 0755 "bin/podman-remote-static-linux_${TARGETARCH}" /podman \
  && fetch https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    /githubcli-archive-keyring.gpg

FROM node:26-bookworm-slim

# GitHub CLI from its official apt repository (cli.github.com/packages). The slim base
# has no CA bundle, so ca-certificates comes first; apt-cache policy then fails the build
# if apt could not read that repository, instead of falling back to Debian's own gh. The
# repository's signing keyring comes from the downloads stage. tini is the init program
# nibfin-host runs as PID 1 of every job container, so that orphaned processes are reaped;
# the image's own entrypoint does not use it.
COPY --from=downloads --chmod=644 /githubcli-archive-keyring.gpg \
  /etc/apt/keyrings/githubcli-archive-keyring.gpg
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && echo "deb [arch=$(dpkg --print-architecture)" \
    "signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg]" \
    "https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-cache policy gh | grep -q "https://cli.github.com/packages" \
  && apt-get install -y --no-install-recommends git gh tini \
  && rm -rf /var/lib/apt/lists/*

# The system libraries and fonts Playwright's Chromium needs, from Playwright's own
# installer at its current release. They need root, which Jobs do not have; a project's
# lockfile still decides the Playwright version and `npx playwright install chromium`
# downloads the browser into the tool cache. The playwright package is not kept.
# Both npm exec calls are one attempt under one limit (see the build stage: 4 attempts of
# 300 s, ended with KILL). A killed attempt cannot clean up, so a retry first empties
# /tmp of its temporary files (all but the mounted script), removes npx's install
# directory, whose leftover lock would delay npm exec, and repairs packages that an
# interrupted apt-get left half installed. dpkg --configure may fail on packages whose
# dependencies are still missing, which apt-get --fix-broken then installs.
RUN --mount=type=bind,source=.github/scripts/retry-step.sh,target=/tmp/retry-step.sh \
  sh /tmp/retry-step.sh 300 "Playwright system libraries" sh -euc ' \
    if [ "$ATTEMPT" -gt 1 ]; then \
      find /tmp -mindepth 1 ! -path /tmp/retry-step.sh -delete; \
      rm -rf /root/.npm/_npx; \
      dpkg --configure -a || true; \
      apt-get install -y --no-install-recommends --fix-broken; \
    fi; \
    npm exec --yes --package=playwright@latest -- playwright --version; \
    npm exec --yes --package=playwright@latest -- playwright install-deps chromium' \
  && rm -rf /var/lib/apt/lists/* /root/.npm

# The static podman-remote client, installed as podman: nibfin-host drives the user's
# rootless Podman service through it (CONTAINER_HOST). It is only a client; a job
# container has no Podman socket to reach.
COPY --from=downloads /podman /usr/local/bin/podman

# uv from Astral's official image, outside HOME so a login volume cannot shadow it.
COPY --from=ghcr.io/astral-sh/uv:0.13 /uv /uvx /usr/local/bin/

# The Claude CLI and rulesync installed unmodified, as published, under /usr/local. The
# install is limited and retried (see the build stage: 4 attempts of 300 s, ended with
# KILL). A retry first removes what an interrupted install can leave, none of which the
# image holds before this step; the base image's npm stays.
RUN --mount=type=bind,source=.github/scripts/retry-step.sh,target=/tmp/retry-step.sh \
  sh /tmp/retry-step.sh 300 "claude-code and rulesync install" sh -euc ' \
    if [ "$ATTEMPT" -gt 1 ]; then \
      rm -rf /usr/local/lib/node_modules/@anthropic-ai \
        /usr/local/lib/node_modules/rulesync \
        /usr/local/lib/node_modules/.rulesync-* \
        /usr/local/bin/claude /usr/local/bin/rulesync /root/.npm; \
    fi; \
    npm install --global @anthropic-ai/claude-code rulesync' \
  && npm cache clean --force

# The protection of the Claude login in agent jobs (src/agent/README.md, "Login
# protection"): bubblewrap, the guard scripts with an unchanged copy of this image's
# loader, libraries and the programs they run, the mount points of a run and Claude
# Code's managed settings. A project image must keep all of them as they are here.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap \
  && rm -rf /var/lib/apt/lists/*
COPY image/login-guard /usr/lib/nibfin-guard
RUN guard=/usr/lib/nibfin-guard \
  && sh "$guard/build.sh" "$guard" "$(readlink -f /usr/local/bin/claude)" \
    /usr/local/bin/node \
  && rm "$guard/build.sh" \
  && install -D -m 0644 "$guard/managed-settings.json" \
    /etc/claude-code/managed-settings.json \
  && rm "$guard/managed-settings.json" \
  && ln -s probe "$guard/probe-link" \
  && test "$(git --exec-path)" = /usr/lib/git-core \
  && mkdir -p /var/lib/nibfin-guard/private /var/lib/nibfin-guard/skills \
    /var/lib/nibfin-guard/ns /var/lib/nibfin-guard/view \
  && chmod 0755 "$guard/exec" "$guard/run" "$guard/check" "$guard/start" "$guard/supervise" \
    "$guard/copy-skill" "$guard/shell/bash" "$guard/bin/git" "$guard/bin/gh" \
    "$guard/bin/node"

COPY --from=build /src/package.json /opt/nibfin/package.json
COPY --from=build /src/node_modules /opt/nibfin/node_modules
COPY --from=build /src/dist /opt/nibfin/dist
COPY --from=build /src/worker-dist /opt/nibfin/worker
COPY skills /opt/nibfin/skills
RUN chmod +x /opt/nibfin/dist/cli/main.js \
  && ln -s /opt/nibfin/dist/cli/main.js /usr/local/bin/nibfin \
  && mkdir /workspace \
  && chown node:node /workspace

# The base image's non-root user (uid/gid 1000); Claude Code refuses
# permission bypass as root.
USER node
WORKDIR /workspace
CMD ["nibfin", "--help"]
