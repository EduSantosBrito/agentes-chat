---
metadata:
  adapted-from: "Private workspace release requirements, Alchemy 2.0.0-beta.88 state store source, and GitHub and Infisical OIDC guides"
---

# 0326. Release the Worker from GitHub Actions

Status: Accepted for the fork's Worker target only. Extends [ADR 0323](0323-worker-bootstrap.md).

## Context

The first release procedure ran on one person's computer. That computer had to hold the Cloudflare sign-in, the Infisical client
secret, and the only copy of Alchemy's state. Nobody else could release, and nothing proved that the released commit had
passed the checks.
The repository is public, so its workflow file, logs, and pull requests are public too.

## Decision

**One workflow, two jobs.** `verify` checks every pull request with no secret. `deploy` needs `verify` to pass and runs only
for `main`
in this repository. A person starts it, or the repository variable `DEPLOY_ON_PUSH` starts it on every push to `main`.
The job stops if `main` no longer points at the checked commit. After the release, it checks the live site.

**The GitHub environment `production` guards the credentials.** It accepts only `main`, should require a reviewer, and holds the
Cloudflare token. GitHub cannot enforce these rules from a file in the repository, so an administrator sets them.

**Infisical trusts the job, not a stored secret.** The job exchanges its GitHub OIDC token for a short-lived Infisical token.
The trust names the exact repository, environment, branch, and workflow. It uses GitHub's immutable subject, so a new owner
of the same repository name does not match. The identity reads only the four application secrets in `/app`.

**Alchemy's production state moves to Cloudflare.** CI computers are disposable, so the state cannot stay in `.alchemy`. It
lives in a separate Worker, `agentes-chat-state`, that Alchemy creates in the same account. The name differs from Alchemy's default store, which other
projects in the account may share. Alchemy still seals secret values with `ALCHEMY_STATE_PASSPHRASE`.
Local development keeps its state on disk.

Only the first attempt of a manual run can opt into a new installation. Normal releases check that the store lists the
existing Worker, database and bucket before passing `--yes` to Alchemy. Otherwise a lost store could look like a new workspace.

**Boat stays off.** The job sets `BOAT_ENABLED=false`. Turning Boat on takes a reviewed change to the workflow.

## Alternatives

- Keep releases on one computer. This needs no remote state, but it keeps every credential and the only state copy on one disk.
- Store the application secrets in GitHub. This removes the OIDC setup, but it creates a second copy to rotate.
- Commit encrypted state to the repository. The repository is public, and two releases could overwrite each other's state.
- Run `alchemy plan` on pull requests. A plan needs the state store's token, which can also write, so pull request code could
  change the state.

## Consequences

Anyone who can change `main` can change what the job does with the production credentials. Branch protection and the reviewer are
therefore part of the release's security. The Cloudflare token is still a stored secret and needs rotation.

The state store is one more address on the internet, on `workers.dev`, protected by a bearer token. The pinned Alchemy
version has no
restorable export of it. Losing the store, its secrets, or the passphrase stops releases but not the running workspace.

The reviewer approves a commit, not a plan of the resource changes. Reviewing the infrastructure code before the merge
replaces that step.

No state moves from an earlier local release. A release against an empty store would create a second, empty database, so an
existing
deployment must stop at the check in the [release
checklist](../../apps/worker/DEPLOY.md#confirm-that-nothing-is-deployed-before-the-first-release).
