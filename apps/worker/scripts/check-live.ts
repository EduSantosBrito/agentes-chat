import { ConfigProvider, Effect } from "effect";
import { z } from "zod";
import { checkout, deployment } from "../src/deployment";

type Release = { url: string; sourceUrl: string };

async function problems({ url, sourceUrl }: Release) {
  const checks = [
    { path: "/api/health", status: 200, body: z.object({ status: z.literal("ok") }) },
    {
      path: "/api/instance",
      status: 200,
      body: z.object({ url: z.literal(url), sourceUrl: z.literal(sourceUrl), signup: z.literal("invite") }),
    },
    { path: "/api/app/me", status: 401, body: z.object({ error: z.object({ code: z.literal("unauthorized") }) }) },
  ];
  const results = await Promise.all(
    checks.map(async ({ path, status, body }) => {
      try {
        const response = await fetch(url + path, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
        if (response.status !== status) return `${path}: expected ${status}, got ${response.status}`;
        const parsed = body.safeParse(await response.json());
        if (parsed.success) return [];
        return `${path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`;
      } catch (error) {
        return `${path}: ${error instanceof Error ? error.message : "request failed"}`;
      }
    }),
  );
  return results.flat();
}

/** Resolves once one round of requests shows the whole release live, and throws after the last round that does not. */
export async function checkLive(release: Release, { attempts = 20, delay = 15_000 } = {}) {
  let found: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Waiting first makes it less likely that a resolver caches a new hostname as missing.
    await Bun.sleep(delay);
    found = await problems(release);
    if (found.length === 0) return;
    process.stderr.write(`Attempt ${attempt} of ${attempts}: ${found.join(" | ")}\n`);
  }
  throw new Error(`${release.url} does not serve this release: ${found.join(" | ")}`);
}

if (import.meta.main) {
  const { env } = await Effect.runPromise(
    deployment({ stage: "prod", dev: false, revision: checkout().revision }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
    ),
  );
  await checkLive({ url: env.PUBLIC_URL, sourceUrl: env.SOURCE_URL });
  process.stdout.write(`Live: ${env.PUBLIC_URL} serves ${env.SOURCE_URL}\n`);
}
