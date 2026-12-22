---
metadata:
  adapted-from: "Private workspace release requirements, Alchemy 2.0.0-beta.88 state store source, Infisical's GitHub Secret Sync guide, and GitHub's secrets reference"
---

# 0326. Release the Worker from GitHub Actions

Status: Accepted for the fork's Worker target only. Extends [ADR 0323](0323-worker-bootstrap.md) and replaces how its
production releases read application secrets.

## Context

The first release procedure ran on one person's computer. That computer had to hold the Cloudflare sign-in, the Infisical
client secret, and the only copy of Alchemy's state. Nobody else could release, and nothing proved that the released commit
had passed the checks. The repository is public, so its workflow file, logs, and pull requests are public too.

## Decision

**One workflow, two jobs.** `verify` checks every pull request with no secret. `deploy` needs `verify` to pass and runs only
for `main` in this repository. A person starts it, or the repository variable `DEPLOY_ON_PUSH` starts it on every push to
`main`. The job stops if `main` no longer points at the checked commit. After the release, it checks the live site.

**The GitHub environment `production` guards the credentials.** It accepts only `main`, should require a reviewer, and holds
the Cloudflare token and the four application secrets. GitHub cannot enforce these rules from a file in the repository, so an
administrator sets them.

**Infisical fills the environment, and the job never calls Infisical.** A GitHub Secret Sync copies the project's `prod`
folder `/app` to `production`. The folder holds only `AGENTES_SECRET`, `OWNER_EMAIL`, `OWNER_CLAIM_SHA256`, and
`ALCHEMY_STATE_PASSPHRASE`, with no imports, and the sync leaves subfolders out. Infisical connects through a GitHub App
installed on this repository alone. The job requests no OIDC token, and the deployment has no Infisical machine identity.

**The sync never deletes.** `CLOUDFLARE_API_TOKEN` and the variable `CLOUDFLARE_ACCOUNT_ID` stay in the same environment,
managed by hand. The names stay unchanged through the key schema `{{secretKey}}`, which matches every secret, so Disable
Secret Deletion is what keeps a sync from deleting the Cloudflare token.

**Alchemy's production state moves to Cloudflare.** CI computers are disposable, so the state cannot stay in `.alchemy`. It
lives in a separate Worker, `agentes-chat-state`, that Alchemy creates in the same account. The name differs from Alchemy's
default store, which other projects in the account may share. Alchemy still seals secret values with
`ALCHEMY_STATE_PASSPHRASE`. Local development keeps its state on disk.

Only the first attempt of a manual run can opt into a new installation. Normal releases check that the store lists the
existing Worker, database, and bucket before passing `--yes` to Alchemy. Otherwise a lost store could look like a new
workspace.

**Boat stays off.** The job sets `BOAT_ENABLED=false`. Turning Boat on takes a reviewed change to the workflow and a separate
sync for its key.

## Alternatives

- Keep releases on one computer. This needs no remote state, but it keeps every credential and the only state copy on one
  disk.
- Let the job read Infisical with GitHub's OIDC token. This keeps the application secrets out of GitHub and gives each run a
  short-lived credential. It also needs a machine identity whose trust fields must all be exact, and every release then
  depends on Infisical being up. The Cloudflare token stays in the environment either way, so the environment needs
  protection anyway.
- Type the application secrets into GitHub by hand. This needs no connection from Infisical, but the two copies can drift
  apart.
- Commit encrypted state to the repository. The repository is public, and two releases could overwrite each other's state.
- Run `alchemy plan` on pull requests. A plan needs the state store's token, which can also write, so pull request code could
  change the state.

## Consequences

Anyone who can change `main` can change what the job does with the production credentials. Branch protection and the reviewer
are therefore part of the release's security. The Cloudflare token is still a stored secret and needs rotation.

The application secrets now have a second, long-lived copy in GitHub. Infisical's GitHub App can write this repository's
secrets, and anyone who can edit `/app` can change what the next release uses.

A sync does not deploy. A changed value reaches the Worker only with the next release. A secret deleted or renamed in
Infisical keeps its old copy in GitHub until someone deletes it, so a release can use a stale value instead of failing.
A secret edited in GitHub can be overwritten by the next sync.

The state store is one more address on the internet, on `workers.dev`, protected by a bearer token. The pinned Alchemy
version has no restorable export of it. Losing the store, its secrets, or the passphrase stops releases but not the running
workspace.

The reviewer approves a commit, not a plan of the resource changes. Reviewing the infrastructure code before the merge
replaces that step.

No state moves from an earlier local release. A release against an empty store would create a second, empty database, so an
existing deployment must stop at the check in the
[release checklist](../../apps/worker/DEPLOY.md#confirm-that-nothing-is-deployed-before-the-first-release).
