# Nibfin job image: the Core CLI with the tools that Nibfin jobs run.
# Built and published by .github/workflows/image.yml; hosts never build it.

# The nibfin-core commit the image is built from, read from the checkout's .git in the
# build context. Only the commit string leaves this stage, so .git never reaches the
# image; the build fails unless HEAD resolves to a full 40-hex commit.
FROM node:24-bookworm-slim AS commit
RUN apt-get update \
  && apt-get install -y --no-install-recommends git \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY .git ./.git
RUN commit="$(git -c safe.directory=/src rev-parse --verify HEAD)" \
  && printf '%s' "$commit" | grep -Eqx '[0-9a-f]{40}' \
  && printf '%s\n' "$commit" > /commit

FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# The Nibfin Worker bundled by the pinned wrangler (no Cloudflare login is needed for a
# dry run), with its config pointing at the bundle; gh nibfin setup deploys the two.
# The bundle answers the build commit on /live (the define inserts it as a JS string
# literal) and build.json records the same commit for gh nibfin upgrade to compare;
# the build fails unless both hold it.
COPY --from=commit /commit /tmp/nibfin-commit
RUN commit="$(cat /tmp/nibfin-commit)" \
  && printf '%s' "$commit" | grep -Eqx '[0-9a-f]{40}' \
  && npm run build \
  && WRANGLER_SEND_METRICS=false npx wrangler deploy --dry-run \
    --config src/worker/wrangler.jsonc --outdir /src/worker-dist \
    --define "NIBFIN_BUILD:\"$commit\"" \
  && sed 's/"main": "index.ts"/"main": "index.js"/' src/worker/wrangler.jsonc \
    > /src/worker-dist/wrangler.jsonc \
  && grep -q '"main": "index.js"' /src/worker-dist/wrangler.jsonc \
  && test -f /src/worker-dist/index.js \
  && grep -qF "\"$commit\"" /src/worker-dist/index.js \
  && printf '{"build": "%s"}\n' "$commit" > /src/worker-dist/build.json \
  && test "$(node -p 'require("/src/worker-dist/build.json").build')" = "$commit" \
  && rm -f /src/worker-dist/README.md \
  && npm prune --omit=dev

# The static podman-remote client of containers/podman's release PODMAN_VERSION, checked
# against that release's shasums; built apart so the archive stays out of the image.
FROM node:24-bookworm-slim AS podman
ARG PODMAN_VERSION=v6.2.1
ARG TARGETARCH
ADD https://github.com/containers/podman/releases/download/${PODMAN_VERSION}/shasums \
  /tmp/podman/
ADD https://github.com/containers/podman/releases/download/${PODMAN_VERSION}/podman-remote-static-linux_${TARGETARCH}.tar.gz \
  /tmp/podman/
RUN cd /tmp/podman \
  && archive="podman-remote-static-linux_${TARGETARCH}.tar.gz" \
  && grep " ${archive}$" shasums | sha256sum --check --strict - \
  && tar -xzf "${archive}" \
  && install -m 0755 "bin/podman-remote-static-linux_${TARGETARCH}" /podman

FROM node:24-bookworm-slim

# GitHub CLI from its official apt repository (cli.github.com/packages). The slim base
# has no CA bundle, so ca-certificates comes first; apt-cache policy then fails the build
# if apt could not read that repository, instead of falling back to Debian's own gh.
ADD --chmod=644 https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  /etc/apt/keyrings/githubcli-archive-keyring.gpg
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && echo "deb [arch=$(dpkg --print-architecture)" \
    "signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg]" \
    "https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-cache policy gh | grep -q "https://cli.github.com/packages" \
  && apt-get install -y --no-install-recommends git gh \
  && rm -rf /var/lib/apt/lists/*

# The system libraries and fonts Playwright's Chromium needs, from Playwright's own
# installer at its current release. They need root, which Jobs do not have; a project's
# lockfile still decides the Playwright version and `npx playwright install chromium`
# downloads the browser into the tool cache. The playwright package is not kept.
RUN npm exec --yes --package=playwright@latest -- playwright --version \
  && npm exec --yes --package=playwright@latest -- playwright install-deps chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm

# The static podman-remote client, installed as podman: nibfin-host drives the user's
# rootless Podman service through it (CONTAINER_HOST). It is only a client; a job
# container has no Podman socket to reach.
COPY --from=podman /podman /usr/local/bin/podman

# uv from Astral's official image, outside HOME so a login volume cannot shadow it.
COPY --from=ghcr.io/astral-sh/uv:0.13 /uv /uvx /usr/local/bin/

# Agent CLIs installed unmodified, as published, under /usr/local.
RUN npm install --global @openai/codex @anthropic-ai/claude-code rulesync \
  && npm cache clean --force

COPY --from=build /src/package.json /opt/nibfin/package.json
# wrangler at the version package.json pins, so gh nibfin setup deploys the Worker
# bundle of this image with the wrangler that built it.
RUN npm install --global \
    "wrangler@$(node -p 'require("/opt/nibfin/package.json").devDependencies.wrangler')" \
  && npm cache clean --force
COPY --from=build /src/node_modules /opt/nibfin/node_modules
COPY --from=build /src/dist /opt/nibfin/dist
COPY --from=build /src/worker-dist /opt/nibfin/worker
COPY skills /opt/nibfin/skills
COPY templates /opt/nibfin/templates
RUN chmod +x /opt/nibfin/dist/cli/main.js \
  && ln -s /opt/nibfin/dist/cli/main.js /usr/local/bin/nibfin \
  && mkdir /workspace \
  && chown node:node /workspace

# The base image's non-root user (uid/gid 1000); Claude Code refuses
# permission bypass as root.
USER node
WORKDIR /workspace
CMD ["nibfin", "--help"]
