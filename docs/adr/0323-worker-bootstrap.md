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
