---
metadata:
  adapted-from: "Worker release requirements, Alchemy 2.0.0-beta.88 providers, and Cloudflare's deployment and recovery guides"
---

# Deploy a private workspace for three people

Use one dedicated Git checkout on an encrypted disk. Run one release at a time from that checkout.
Keep development and its `.env` in a [separate checkout](README.md). Never copy a local database into production.
The first deployment creates a private bucket and database on R2 and D1, and a Worker with a Durable Object.
Cloudflare runs the scheduled handler every five minutes.

## Check the release offline

1. Start with a clean checkout of the public fork at the commit you intend to run. Use the repository's Bun version.
   Replace `chat.example.com` with an unused hostname in an active Cloudflare zone in the target account.
   Use a lowercase HTTPS origin without a port, path, query, credentials, or fragment.
2. Install the locked dependencies and rebuild the web client from that same checkout. Then run the offline check.
   Only the check itself is offline.

   ```sh
   bun install --frozen-lockfile
   bun run --cwd apps/web build
   cd apps/worker
   export PUBLIC_URL=https://chat.example.com
   export BOAT_ENABLED=false
   export BOAT_NETWORK=deny
   bun --no-env-file scripts/check-release.ts
   ```

3. Check the hostname, Boat setting, and source link in the output. Open the link signed out of GitHub.
   It must show the exact commit and its complete source. If it does not, stop before deployment.
   The Worker sets `SOURCE_URL` to the public fork's `tree/<HEAD>` URL for the AGPL source offer.
   The check warns about local changes. Production refuses them. Rebuild after switching commits.

The check uses Alchemy's production bundler and asset reader without loading the stack, credentials, or state.
It checks for the SPA entry point and applies the [Worker size limit](https://developers.cloudflare.com/workers/platform/limits/)
of 64 MiB uncompressed. The pinned Alchemy reader accepts at most 20,000 files of up to 25 MiB each.
Only Cloudflare can confirm the one-second startup limit, account permissions, and DNS and certificate readiness.

## Configure the deployment account

Use Workers Paid for password hashing. Confirm the budget for Workers, Durable Objects, R2 and D1 before provisioning.
Enable R2 in the account. Configure an HTTP-to-HTTPS redirect for the chosen hostname.
Leave the hostname free for the [Worker custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
Alchemy disables both the stable `workers.dev` URL and version previews. Do not add alternate routes.

1. In Infisical, use project slug `agentes-chat`, environment `prod`, and folder `/app`.
   Create separate production values in your password manager. Set these direct secrets without imports or references:
   - `AGENTES_SECRET`: 48 random bytes encoded as hex. Changing it invalidates authentication material.
   - `OWNER_CLAIM_SHA256`: the lowercase hex SHA-256 digest of a new 64-character random hex token.
     Hash the **text** without a newline. Keep the token itself only in the owner's password manager.
   - `ALCHEMY_STATE_PASSPHRASE`: a different 48 random bytes encoded as hex. Escrow a recovery copy separately.
     Losing it prevents Alchemy from opening encrypted state. Do not replace it like an application secret.
2. Grant an Infisical machine identity access to look up that project and read those secrets.
   Use Universal Auth with the identity's client ID and client secret. A user token cannot resolve a project slug.
3. From `apps/worker`, use a clean interactive shell with no `.env`, `CI`, `ALCHEMY_DIR`, `INFISICAL_*`, or
   `CLOUDFLARE_*` overrides. Set the three public variables as above. Configure the profile once:

   ```sh
   umask 077
   alchemy() { bun --no-env-file ./node_modules/alchemy/bin/cli.js "$@"; }
   alchemy profile create chat-prod
   alchemy profile edit --profile chat-prod --add Cloudflare
   alchemy profile edit --profile chat-prod --add Infisical
   ```

   Select the correct Cloudflare account. Use OAuth or a scoped deployment token with access to Worker scripts,
   bindings, routes, R2, D1, and zone lookup. Enter credentials at the prompts, never on the command line.
   Alchemy prefers complete environment credentials over the selected profile. In CI it requires environment credentials.
   The deployment profile stays on the release host. Only Infisical can supply production application and state secrets.

## Deploy and check the workspace

For an update, [back up the workspace](#back-up-the-workspace) first. `plan` is an **online** operation.
Inspect the account, hostname, and changes before approving `deploy`. Stop on unexpected creates or replacements.
Never use `--adopt` to work around missing state. Alchemy applies database migrations as part of deployment.

```sh
alchemy plan --stage prod --profile chat-prod
alchemy deploy --stage prod --profile chat-prod
curl -fsS "$PUBLIC_URL/api/health"
curl -fsS "$PUBLIC_URL/api/instance"
curl -sS -o /dev/null -w '%{http_code}\n' "$PUBLIC_URL/api/app/me"
```

1. Expect `status: ok`, the configured `url` and `sourceUrl`, and a signed-out `401` on `/api/app/me`.
   On a new database, `ownerClaim` is `true`.
2. In Cloudflare, confirm that only the chosen hostname serves the Worker and that `FILES` has no public domain.
   Check the five-minute trigger and confirm a successful scheduled invocation after it propagates.
3. On the first deployment, open `https://chat.example.com/owner#claim=TOKEN` privately with the real hostname and token.
   Create the owner account and workspace. Verify that `ownerClaim` is now `false`. Discard the private link.
4. Invite two people with separate, private links. Sign in on a narrow browser and in Tauri using the same server origin.
   Send a message, reload its channel, and download an attachment from another member's session.
   Confirm that the source link opens the released commit. Keep each person's subscription login on their own computer.

## Enable ephemeral VMs only if approved

Boat is off by default. To allow paid VM jobs, configure a dedicated Boat service key as `BOAT_API_KEY` in
`/app/boat` in the same Infisical environment. Grant the machine identity read access to that folder.
Only `BOAT_ENABLED=true` reads that folder. Choose a network policy before enabling jobs:

- Keep `BOAT_NETWORK=deny` to require [native network controls](https://docs.boat.dev/network-policy).
  Boat requires a $500/month or higher plan, or an account that retained this feature.
  If Boat rejects the requested policy, the Worker does not retry with internet access.
- On the [$20/month per seat plan](https://boat.dev/pricing), set `export BOAT_NETWORK=standard` only if you
  accept Boat's default internet access. This option lets **only the workspace owner** run private VMs.
  Private visibility does not prevent commands from sending data to the internet or exposing ports.
  Review [the VM lifecycle and limits](BOAT.md) before enabling either mode.

Set `export BOAT_ENABLED=true` and repeat the check, plan, and deploy. Verify both Boat settings in the offline check.
Never use a personal model credential. Do not submit tokens or private configuration in commands.

To disable Boat, first stop new jobs and confirm that no VMs remain in Boat. Set `export BOAT_ENABLED=false` and
redeploy before revoking the service key. The Worker requires both the flag and the key to create a VM.
Local development rejects `true`.

## Back up the workspace

Keep encrypted backups outside the checkout. Back up after the first deployment and before each update.
Use a separately authenticated Wrangler installation and a [read-only rclone remote named `r2`](https://developers.cloudflare.com/r2/examples/rclone/).
Set `DATABASE` and `BUCKET` to the physical names behind `DB` and `FILES` in Cloudflare. Set `BACKUP_ROOT` to a private,
encrypted directory. Pause writes, including runners and scheduled jobs, while taking a consistent snapshot.

```sh
set -eu
umask 077
backup=$(mktemp -d "${BACKUP_ROOT:?}/chat.XXXXXXXX")
git rev-parse HEAD > "$backup/revision"
tar -czf "$backup/alchemy.tar.gz" .alchemy
wrangler d1 time-travel info "${DATABASE:?}" > "$backup/bookmark"
wrangler d1 export "$DATABASE" --remote --output="$backup/database.sql"
rclone copy "r2:${BUCKET:?}" "$backup/files"
rclone check "r2:$BUCKET" "$backup/files" --download
```

Record the live Worker version, account, hostname, and Boat setting with the backup. Verify the archive and
[SQL export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) in isolation. Resume scheduled jobs and writes.
Alchemy stores local resource state in `.alchemy/`, not in the application database. Its passphrase protects `Redacted` values, not the entire directory.
Treat the directory, authentication profile, SQL dump, and files as secrets. Never commit or publish them.

## Roll back a release

1. Stop new writes. If the previous version supports the current schema, bindings, and secrets, select it under
   **Workers & Pages** → the Worker → **Deployments** → **Rollback**. Check the Boat setting before restoring a version.
   [Worker rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) does not undo database migrations or R2 writes.
2. For incompatible schema changes, prefer a forward fix. Restore data only after approving the loss of later writes
   and taking a fresh backup. Use the saved [database Time Travel bookmark](https://developers.cloudflare.com/d1/reference/time-travel/)
   within its retention window. Restore matching R2 objects from the same backup. Review restored sessions, invitations,
   and pending jobs before reopening the workspace.
3. Keep the latest Alchemy state. Restore its backup only if state was lost, never to undo a deploy.
   Reconcile the live version with the intended Git revision through a fresh build, check, plan, and deploy.
   Repeat the smoke checks before resuming normal use. Never run `alchemy destroy` for a rollback.
