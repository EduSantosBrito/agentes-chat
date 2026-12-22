#!/usr/bin/env bash
# The private workspace's checks: the Cloudflare Worker and the web and desktop clients that use it.
# .github/workflows/workspace.yml runs this same script. It stops at the first failure, under that step's heading.
# Only the install uses the network. Nothing here deploys or needs a secret.
# Usage: bun run ci:local (Linux, with Node 24 and the Bun version in package.json)
set -euo pipefail
shopt -s failglob
cd "$(dirname "$0")/.."

# On WSL, `bun` may be the Windows one, which would install Windows packages into this checkout.
if [ "$(bun -p process.platform)" != linux ]; then
  echo "ci:local needs the Linux build of Bun first on the PATH" >&2
  exit 2
fi

# The release check reads these: always the production domain, with paid VMs off.
export CI=true BOAT_ENABLED=false BOAT_NETWORK=deny
unset PUBLIC_URL

step() {
  printf '\n==> %s\n' "$*"
  "$@"
}

step bun install --frozen-lockfile
step bun run lint
step bun run check:boundaries
step bun run check:licenses

for dir in packages/{i18n,client,ui} apps/{worker,web,desktop}; do
  step bun run --cwd "$dir" typecheck
done

# One process per file: mocks, timers and DOM state left by one file never reach the next.
tests=(
  apps/worker/test/*.test.ts
  packages/i18n/test/*.test.ts
  apps/web/test/i18n-*.test.ts
  apps/web/test/{auth-pages,owner-page}.test.tsx
  apps/web/test/team-{agent-attribution,agent-chat,assistants,chat,files,workspace}.test.tsx
  apps/web/test/desktop-*.test.ts*
  apps/desktop/test/*.test.ts*
)
for file in "${tests[@]}"; do
  step bun test --timeout 20000 "./$file"
done

step bun run --cwd apps/web build
step bun run --cwd apps/desktop build
cd apps/worker
step bun --no-env-file scripts/check-release.ts

printf '\nWorkspace checks passed\n'
