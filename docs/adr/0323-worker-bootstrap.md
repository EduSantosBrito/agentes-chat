---
metadata:
  adapted-from: "Human requirements for a private Cloudflare fork with Alchemy, a fresh database and individual subscriptions"
---

# 0323. Start the private workspace on a Cloudflare Worker

Status: Accepted for the fork's Worker target only.

The desktop app checks `/api/instance` and opens the server's web app. Both clients use the same
origin, session cookies, and API types. Alchemy serves the existing web build as static assets.
It routes API requests to Hono before the single-page fallback.

This target starts with an empty [SQLite](https://developers.cloudflare.com/d1/) database. Its migrations are independent of the Postgres history.
The original server still uses Postgres and its own startup path ([ADR 0005](0005-postgres-outbox.md)).
The Worker does not run its job loop. Alchemy applies migrations before serving requests.
The Worker test checks Better Auth against those migrations instead of inspecting every table on every request.

The first account requires a private owner link. The Worker inserts the owner and password account in one
batch, conditional on an empty user table. Better Auth issues and revokes sessions. A second batch
creates the owner's workspace and general channel together. A repeated submission returns the same
workspace. The owner is the only member until invitations and membership checks exist.

Alchemy reads application secrets at deployment. The Worker receives no Infisical or Cloudflare
administration credentials. Model subscriptions belong to individuals. The Worker neither collects
provider sessions nor forwards them to virtual machines. Boat is reserved for ephemeral compute.

The [local setup](../../apps/worker/README.md) ends at the first agent selection screen.
This target does not yet support agent creation, chat, or team access.

## Addendum (2026-12-22): one production hostname and a named owner

Production always serves `https://chat.georankup.com`. The code fixes the hostname and derives `PUBLIC_URL` from it, so a
release cannot advertise one origin and serve another. Alchemy attaches the hostname as a Worker custom domain, and Cloudflare
manages its DNS record. Local development keeps its `localhost` origin.

The first account now requires both the private owner token and the address in `OWNER_EMAIL`. A leaked owner link alone no
longer creates the owner account. The token still works only while the user table is empty. In production, Alchemy reads
`OWNER_EMAIL` from Infisical with the other application secrets, because this repository is public. A local `.env` holds a made-up address.

The Worker also compares `OWNER_EMAIL` with the recorded owner of an existing workspace. On a mismatch, that owner cannot enter
the workspace and their pending invitations open nothing. Other members keep access, and the data stays. The new address gains
nothing, so changing the setting is not an ownership transfer. Restoring the owner's address restores access.

The Worker does not verify that anyone controls their mailbox. Everyone except the owner joins through the invitations in
[ADR 0324](0324-worker-team-chat.md).

## Addendum (2026-12-22): where a release reads its secrets

Production releases no longer read Infisical directly. Infisical syncs the application secrets, `OWNER_EMAIL` included, to a
protected GitHub environment, and Alchemy reads them from the deploy job. Infisical stays the place to edit them, and the
Worker still receives no Infisical or Cloudflare administration credentials.
[ADR 0326](0326-worker-release-from-github-actions.md) has the decision.
