#!/usr/bin/env bash
# Deploys the prod stage. `deploy --yes` silently creates a missing state store, and an empty one would make Alchemy
# create a new, empty database and bucket. So a release first proves that the store still knows what is deployed.
# INITIAL_DEPLOY=true skips that proof: only for a first installation, or to finish one that stopped halfway.
set -euo pipefail
cd "$(dirname "$0")/.."

# Without CI=true, even `state list` would create a missing store.
export CI=true
alchemy=(bun --no-env-file ./node_modules/alchemy/bin/cli.js)
stage=AgentesChat/prod

case "${INITIAL_DEPLOY:-}" in
  true) echo "First installation: a missing state store will be created." ;;
  false)
    # Lists names only, never a record's contents. Alchemy's own error goes to stderr.
    if ! paths=$("${alchemy[@]}" state list --backend cloudflare --name agentes-chat-state "$stage" --no-input); then
      echo "Refusing to deploy: could not list $stage in the state store." >&2
      exit 1
    fi
    for resource in DB FILES Worker; do
      if ! grep -Fxq -- "$stage/$resource" <<<"$paths"; then
        echo "Refusing to deploy: the state store has no $stage/$resource." >&2
        exit 1
      fi
    done
    ;;
  *)
    echo "INITIAL_DEPLOY must be true or false." >&2
    exit 1
    ;;
esac

exec "${alchemy[@]}" deploy --stage prod --yes --no-input
