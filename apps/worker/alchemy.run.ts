import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import { Config, ConfigProvider, Effect, Schema } from "effect";
import type { TeamLive } from "./src/live";

const publicUrl = Config.schema(
  Schema.URL.check(
    Schema.makeFilter(
      (url) =>
        ((url.protocol === "https:" || url.protocol === "http:") && url.href === `${url.origin}/`) ||
        "PUBLIC_URL must be an HTTP(S) origin without a path, credentials, query, or fragment",
    ),
  ),
  "PUBLIC_URL",
);

const worker = Effect.gen(function* () {
  const { dev } = yield* Alchemy.AlchemyContext;
  const origin = dev ? publicUrl.pipe(Config.withDefault(new URL("http://localhost:1337"))) : publicUrl;
  const url = yield* origin;
  if (!dev && url.protocol !== "https:") throw new Error("Production requires an HTTPS origin");
  return yield* Cloudflare.Worker("Worker", {
    main: "./src/index.ts",
    compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
    dev: dev ? { port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), strictPort: true } : undefined,
    assets: {
      directory: "../web/dist",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*"],
    },
    env: {
      DB: Cloudflare.D1.Database("DB", { migrations: "./migrations" }),
      LIVE: Cloudflare.DurableObject<TeamLive>("LIVE", { className: "TeamLive" }),
      PUBLIC_URL: url.origin,
      AGENTES_SECRET: Config.schema(Schema.Redacted(Schema.String.check(Schema.isMinLength(32))), "AGENTES_SECRET"),
      OWNER_CLAIM_SHA256: Config.schema(
        Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
        "OWNER_CLAIM_SHA256",
      ),
    },
  });
});

export type WorkerEnv = Cloudflare.InferEnv<typeof worker>;

export default Alchemy.Stack(
  "AgentesChat",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
    secrets: ({ stage, alchemyContext }) => {
      if (alchemyContext.dev) {
        if (stage === "prod") throw new Error("Local development cannot use the prod stage");
        return Alchemy.Secrets.DotEnv();
      }
      if (stage !== "prod") throw new Error("Use alchemy dev locally or --stage prod for production");

      const shell = ConfigProvider.fromEnv();
      return [
        Alchemy.Secrets.ProcessEnv({ disabled: true }),
        ConfigProvider.layer(
          ConfigProvider.make((path) =>
            path[0] === "AGENTES_SECRET" || path[0] === "OWNER_CLAIM_SHA256"
              ? Effect.succeed(undefined)
              : shell.load(path),
          ),
        ),
        Infisical.Secrets({ project: "agentes-chat", environment: "prod", path: "/app", includeImports: false }),
      ];
    },
  },
  Effect.gen(function* () {
    const app = yield* worker;
    return { url: app.url };
  }),
);
