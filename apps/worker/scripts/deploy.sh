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
app_secrets=(AGENTES_SECRET OWNER_EMAIL OWNER_CLAIM_SHA256 ALCHEMY_STATE_PASSPHRASE)

# GitHub passes a missing secret as an empty value. Alchemy checks the format of each value later.
missing=()
for name in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID "${app_secrets[@]}"; do
  [ -n "${!name:+set}" ] || missing+=("$name")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Refusing to deploy: set ${missing[*]} in the production environment." >&2
  exit 1
fi

case "${INITIAL_DEPLOY:-}" in
  true) echo "First installation: a missing state store will be created." ;;
  false)
    # Lists names only, never a record's contents, so it gets no application secret. Unlike deploy, it would also
    # read a local .env. Alchemy's own error goes to stderr.
    if ! paths=$(env -uBOAT_API_KEY "${app_secrets[@]/#/-u}" "${alchemy[@]}" state list --backend cloudflare \
      --name agentes-chat-state "$stage" --env-file /dev/null --no-input); then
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
