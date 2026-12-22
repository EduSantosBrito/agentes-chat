---
metadata:
  adapted-from: "Worker release requirements, Alchemy 2.0.0-beta.88 providers, GitHub and Infisical OIDC guides, and Cloudflare's deployment and recovery guides"
---

# Deploy a private workspace for three people

GitHub Actions is the only way to release production. The **Deploy production** job in the
[Workspace CI workflow](../../.github/workflows/workspace.yml) runs after **Verify workspace** passes, and only for `main` in
`EduSantosBrito/agentes-chat`. [ADR 0326](../../docs/adr/0326-worker-release-from-github-actions.md) explains why.

**Never run Alchemy with `--stage prod` on your own computer, not even `plan`.** Outside CI, the pinned Alchemy version creates
a missing state store without asking. Keep development and its `.env` in a [local checkout](README.md).
Never copy a local database into production.

Production always uses `https://chat.georankup.com`. A release manages these Cloudflare resources:

- The application Worker with its Durable Object, private storage on R2 and D1, custom domain, and five-minute schedule.
- `agentes-chat-state`, a separate Worker that stores Alchemy's record of those resources. It has a `workers.dev` address
  and answers state requests only with a bearer token. It does not serve the application.

The commands in this guide are for bash. From fish, run `bash` first and stay in that shell.

## Check the release offline

The deploy job repeats this check. Run it yourself to see the result before you merge.

1. Start with a clean checkout of the commit you intend to release. Use the repository's Bun version.
2. Install the locked dependencies and rebuild the web client from that same checkout. Then run the offline check.
   Only the check itself is offline. It needs no account or secret.

   ```sh
   bun install --frozen-lockfile
   bun run --cwd apps/web build
   cd apps/worker
   export BOAT_ENABLED=false
   export BOAT_NETWORK=deny
   bun --no-env-file scripts/check-release.ts
   ```

3. Check the hostname, Boat setting, and source link in the output. After you push the commit, open the link signed out of GitHub.
   It must show the exact commit and its complete source. If it does not, do not deploy.
   The Worker sets `SOURCE_URL` to the public fork's `tree/<HEAD>` URL for the AGPL source offer.
   The check warns about local changes. Production refuses them. Rebuild after switching commits.

The check uses Alchemy's production bundler and asset reader without loading the stack, credentials, or state.
It checks for the SPA entry point and applies the [Worker size limit](https://developers.cloudflare.com/workers/platform/limits/)
of 64 MiB uncompressed. The pinned Alchemy reader accepts at most 20,000 files of up to 25 MiB each.
Only Cloudflare can confirm the one-second startup limit, account permissions, and DNS and certificate readiness.

## Prepare Cloudflare

Use Workers Paid for password hashing. Confirm the budget for Workers, Durable Objects, R2 and D1 before provisioning.

1. Enable R2 in the account. Confirm that the `georankup.com` zone is active in the same account.
2. Under **Workers & Pages**, confirm that the account has a `workers.dev` subdomain. The state store needs one, and the
   first release fails without it. The application Worker keeps its own `workers.dev` address and version previews off.
3. Check that `chat.georankup.com` has no DNS record and serves no other Worker. Do not create a record for it.
   Alchemy attaches the hostname as a
   [Worker custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), and Cloudflare
   creates the DNS record and the certificate. If the hostname is in use, stop and find out what uses it.
4. Configure an HTTP-to-HTTPS redirect for `chat.georankup.com`. Do not add alternate routes.
5. Create an API token for this deployment only. Limit it to this one account and to the `georankup.com` zone.
   Set an expiry date and replace the token before that date.

   | Scope | Permission | Used for |
   | --- | --- | --- |
   | Account | `Workers Scripts: Edit` | Both Workers, the Durable Objects, the schedule, and the custom domain |
   | Account | `D1: Edit` | The database and its migrations |
   | Account | `Workers R2 Storage: Edit` | The private bucket |
   | Account | `Secrets Store: Edit` | The state store's access token and encryption key |
   | Account | `Account Settings: Read` | Account lookup |
   | Zone | `Zone: Read` | Zone lookup by name |
   | Zone | `Workers Routes: Edit` | The hostname's routing |

   This list comes from the pinned providers and [Alchemy's CI guide](https://alchemy.run/environments/ci/).
   No release has tested it yet. If Cloudflare refuses a call, add only the permission that call needs.
   Never use the Global API Key.

## Prepare Infisical

1. In Infisical, use project slug `agentes-chat`, environment `prod`, and folder `/app`.
   Create separate production values in your password manager. Set these direct secrets without imports or references:
   - `AGENTES_SECRET`: 48 random bytes encoded as hex. Changing it invalidates authentication material.
   - `OWNER_EMAIL`: the one address the owner signs in with. Never commit it.
     For a workspace that already has an owner, see [Add the owner's address](#add-the-owners-address-to-an-existing-workspace).
   - `OWNER_CLAIM_SHA256`: the lowercase hex SHA-256 digest of a new 64-character random hex token.
     Hash the **text** without a newline. Keep the token itself only in the owner's password manager.
   - `ALCHEMY_STATE_PASSPHRASE`: a different 48 random bytes encoded as hex. Escrow a recovery copy separately.
     Losing it prevents Alchemy from opening encrypted state. Do not replace it like an application secret.
2. Create a machine identity for this deployment only. Add it to the project with permission to look up the project and to
   read secret values in `prod` under `/app`. Do not grant `/app/boat`, other environments, or write access.
   If your plan has no custom roles, a built-in role can also read the project's other folders. Keep other secrets out of
   this project.
3. Add [OIDC Auth for GitHub](https://infisical.com/docs/documentation/platform/identities/oidc-auth/github) to the identity.
   Enter every value exactly, without wildcards. Infisical does not check a field that you leave blank.

   | Field | Value |
   | --- | --- |
   | OIDC Discovery URL | `https://token.actions.githubusercontent.com` |
   | Issuer | `https://token.actions.githubusercontent.com` |
   | Subject | `repo:EduSantosBrito@19692650/agentes-chat@1503717777:environment:production` |
   | Audiences | `https://app.infisical.com` |
   | Claim `repository` | `EduSantosBrito/agentes-chat` |
   | Claim `repository_id` | `1503717777` |
   | Claim `environment` | `production` |
   | Claim `ref` | `refs/heads/main` |
   | Claim `workflow_ref` | `EduSantosBrito/agentes-chat/.github/workflows/workspace.yml@refs/heads/main` |

   The numbers in the subject are GitHub's permanent owner and repository IDs. GitHub uses this
   [immutable subject format](https://docs.github.com/en/actions/reference/security/oidc) for repositories created after July
   15, 2026.
   The subject of a job with an environment does not name the branch, so the `ref` claim must.
4. Set the access token's lifetime and maximum lifetime to 600 seconds. The job uses the token right after it signs in.
5. Remove Universal Auth from the identity, so that no stored client secret can sign in.
6. Copy the identity's ID for the next section. The ID is not a secret.

The workflow uses Infisical's US cloud. For another region, set the variable `INFISICAL_API_URL` in the `production` environment
to that region's `https://` address. The audience stays `https://app.infisical.com`.

## Prepare GitHub

**Create the environment before the first deployment run.** If a workflow names an environment that does not exist, GitHub
[creates it without protection
rules](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).

1. Protect `main`. Require a pull request and the **Verify workspace** status check, and block force pushes.
   Anyone who can change `main` can change what the deploy job does with its credentials.
2. Under **Settings → Environments**, create `production`.
3. Under **Deployment branches and tags**, choose **Selected branches and tags**. Add one branch rule, `main`, and no tag rule.
4. Add **Required reviewers**. If the team has a second reviewer, also select **Prevent self-review**.
   Turn off the option that lets administrators bypass the rules.
5. In that environment, add the secret `CLOUDFLARE_API_TOKEN`. Add the variables `CLOUDFLARE_ACCOUNT_ID` and
   `INFISICAL_IDENTITY_ID`.
   Do not create them at repository level, where workflows on other branches can read them.
6. Leave the repository variable `DEPLOY_ON_PUSH` unset until a manual release works.

Type each credential directly into the GitHub, Infisical, or Cloudflare page. Never send one through chat, an issue,
a commit, or a workflow input. The four application secrets stay in Infisical. Do not copy them to GitHub.

## Confirm that nothing is deployed before the first release

The first release starts with an empty state store. It does not import `.alchemy` from any computer.
**If an earlier local release exists, an empty store makes Alchemy create a second, empty database and bucket.**

1. In Cloudflare, look for Workers and for storage on R2 and D1. Their names begin with `agenteschat`, in any letter case.
2. Confirm that `chat.georankup.com` still serves nothing. Confirm that no Worker is named `agentes-chat-state`.
3. If you find any of these, do not run the deploy job. This guide has no procedure to move an existing deployment or its state.
   Leave the resources and their local `.alchemy` directory as they are until a reviewed migration exists.

Never use `--adopt` to work around missing state.

The first release passes `--yes`, which lets Alchemy create the state store in CI. Alchemy also creates two secrets in the
account's Secrets Store, `AlchemyStateStoreToken_agentes_chat_state` and `AlchemyStateStoreEncryptionKey_agentes_chat_state`.
**Never delete or edit the state Worker or these two secrets.**

## Deploy and check the workspace

The job does not show a plan for approval. Review the changes in `apps/worker` since the live commit instead, especially
`alchemy.run.ts`, `src/deployment.ts`, and `migrations/`. Do not rename the stack, the state store, or the `Worker`, `DB`,
and `FILES` resources, because Alchemy treats a renamed resource as a new one.

1. For an update, [back up the workspace](#back-up-the-workspace). Deployment applies database migrations.
2. Open **Actions → Workspace CI → Run workflow**. Choose `main` and select **Deploy main to production after the checks pass**.
   Without this option, the run only checks.
   - **New installation:** after confirming the account is empty, also select **First installation only**.
     The CLI equivalent is `gh workflow run workspace.yml --ref main -f deploy=true -f initial_deploy=true`.
   - **Updates:** leave the second box unchecked. Use `gh workflow run workspace.yml --ref main -f deploy=true`.
     Updates, automatic releases and reruns require the `DB`, `FILES` and `Worker` records in `AgentesChat/prod`.
     If any record is missing, investigate the account and state store. Never select first installation to bypass this check.
3. Wait for **Verify workspace**. Then check the commit and approve **Deploy production**.
   If `main` moved after the run started, the job stops before it deploys. Start a new run.
4. Wait for **Check the live site**. It tries up to 20 times, waiting 15 seconds before each attempt. It expects `status: ok`, the production `url`, the
   released `sourceUrl`, invitation-only sign-up, and a signed-out `401` on `/api/app/me`.
   If this step fails, **the release can already be live**. Check the site before you retry or [roll back](#roll-back-a-release).
5. In Cloudflare, confirm that only `chat.georankup.com` serves the application Worker and that `FILES` has no public domain.
   Check the five-minute trigger and confirm a successful scheduled invocation after it propagates.

GitHub runs one release at a time and does not cancel one in progress. A newer waiting release replaces an older waiting one.

If Infisical refuses the sign-in, compare the identity's fields with the table above. Check the subject prefix with
`gh api repos/EduSantosBrito/agentes-chat/actions/oidc/customization/sub --jq .sub_claim_prefix`.
Never use a wildcard or print the token in a log.

If the first installation stops partway, keep everything it created. Inspect the account and state before trying again.
Only a new manual run can resume an incomplete first installation with both boxes checked. If the application already
serves users, use the update path instead.

### Open the workspace for the first time

1. Open `https://chat.georankup.com/api/instance`. On a new database, `ownerClaim` is `true`.
2. Open `https://chat.georankup.com/owner#claim=TOKEN` privately with the real token.
   Create the owner account with the `OWNER_EMAIL` address, then the workspace. The Worker refuses the token with any
   other address, and the address without the token. Verify that `ownerClaim` is now `false`. Discard the private link.
3. Invite two people by email address. Send each person their own link privately. A link expires after 24 hours.
   Sign in on a narrow browser and in Tauri using the same server origin.
   Send a message, reload its channel, and download an attachment from another member's session.
   Confirm that the source link opens the released commit. Keep each person's subscription login on their own computer.

### Deploy on every push to main

After a manual release works, you can set the repository variable `DEPLOY_ON_PUSH` to `true`. Every push to `main` that passes the
checks then starts a release. Required reviewers still approve each one, which leaves time for a backup.
Without required reviewers, a merge applies its migrations with no pause, so leave the variable unset.
To stop automatic releases, delete the variable.

## Add the owner's address to an existing workspace

A workspace created before `OWNER_EMAIL` existed needs the secret before its next deployment.

**If `OWNER_EMAIL` does not match the current owner, that owner loses access to the workspace.** Their pending invitations
stop working, and the new address gets no access. Other members keep theirs. The setting does not transfer ownership or
delete data.

1. Find the address that the current owner signs in with.
2. Set that address as `OWNER_EMAIL` in `/app`. Then [back up and deploy](#deploy-and-check-the-workspace) as for any update.
3. Sign in as the owner and confirm that the workspace opens.

To recover from a mismatch, set the current owner's address and deploy again.

## Enable ephemeral VMs only if approved

Boat is off. The deploy job sets `BOAT_ENABLED=false` and `BOAT_NETWORK=deny`, so every release turns Boat off. No GitHub
variable changes
these values. To allow paid VM jobs, get approval for a pull request that changes them in the workflow. Before you merge it,
configure
a dedicated Boat service key as `BOAT_API_KEY` in `/app/boat` in the same Infisical environment.
Grant the machine identity read access to that folder. Only `BOAT_ENABLED=true` reads that folder.
Choose a network policy before enabling jobs:

- Keep `BOAT_NETWORK=deny` to require [native network controls](https://docs.boat.dev/network-policy).
  Boat requires a $500/month or higher plan, or an account that retained this feature.
  If Boat rejects the requested policy, the Worker does not retry with internet access.
- On the [$20/month per seat plan](https://boat.dev/pricing), set `BOAT_NETWORK=standard` in that pull request only if you
  accept Boat's default internet access. This option lets **only the workspace owner** run private VMs.
  Private visibility does not prevent commands from sending data to the internet or exposing ports.
  Review [the VM lifecycle and limits](BOAT.md) before enabling either mode.

Run the offline check with the same two values and verify them in its output. Then merge and deploy.
Never use a personal model credential. Do not submit tokens or private configuration in commands.

To disable Boat, first stop new jobs and confirm that no VMs remain in Boat. Restore
`BOAT_ENABLED=false` in the workflow and deploy before revoking the service key. The Worker requires both the flag and the
key to create a VM.
Local development rejects `true`.

## Back up the workspace

Back up after the first deployment and before each update. Keep encrypted backups outside the checkout.
Use a separately authenticated Wrangler installation and a [read-only rclone remote named
`r2`](https://developers.cloudflare.com/r2/examples/rclone/).
Do not reuse the deployment token.
Set `DATABASE` and `BUCKET` to the physical names behind `DB` and `FILES` in Cloudflare. Set `BACKUP_ROOT` to a private,
encrypted directory. Pause writes, including runners and scheduled jobs, while taking a consistent snapshot.

```sh
set -eu
umask 077
backup=$(mktemp -d "${BACKUP_ROOT:?}/chat.XXXXXXXX")
curl -fsS https://chat.georankup.com/api/instance > "$backup/instance.json"
wrangler d1 time-travel info "${DATABASE:?}" > "$backup/bookmark"
wrangler d1 export "$DATABASE" --remote --output="$backup/database.sql"
rclone copy "r2:${BUCKET:?}" "$backup/files"
rclone check "r2:$BUCKET" "$backup/files" --download
```

The `sourceUrl` in `instance.json` names the live commit. Record the live Worker version, account, and Boat setting with the
backup.
Verify the [SQL export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) in isolation.
Resume scheduled jobs and writes. Treat the SQL dump and files as secrets. Never commit or publish them.

### Protect the deployment state

This backup does not include Alchemy's state, and the pinned Alchemy version has no command that exports it for a later restore.
The state lives only in `agentes-chat-state`. Reading it takes the two Secrets Store secrets, and its secret values also
need `ALCHEMY_STATE_PASSPHRASE`. The `.alchemy` directory in a checkout holds local development data only.

If the state Worker, either secret, or the passphrase is lost, the workspace keeps running but you cannot release.
Turn off `DEPLOY_ON_PUSH`, do not run the deploy job, and do not replace the lost secret.
A release against an empty store creates a second, empty database and bucket.

## Roll back a release

1. Delete `DEPLOY_ON_PUSH` if it is set, and do not approve waiting releases. The next release replaces a rollback.
2. Stop new writes. If the previous version supports the current schema, bindings, and secrets, select it under
   **Workers & Pages** → the application Worker → **Deployments** → **Rollback**. Check the Boat setting before restoring a
   version.
   [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) does not undo database
   migrations or R2 writes.
3. For incompatible schema changes, prefer a forward fix. Restore data only after approving the loss of later writes
   and taking a fresh backup. Use the saved [database Time Travel
   bookmark](https://developers.cloudflare.com/d1/reference/time-travel/)
   within its retention window. Restore matching R2 objects from the same backup. Review restored sessions, invitations,
   and pending jobs before reopening the workspace.
4. Revert or fix the change on `main`, then deploy as usual. The job releases only the current `main`, so
   a rerun of an older run cannot restore an older commit. Keep any migration that production already applied.
5. Repeat the checks before resuming normal use. Leave `agentes-chat-state` as it is, and never run `alchemy destroy` for a
   rollback.
