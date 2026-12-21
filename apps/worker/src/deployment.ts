import { execFileSync } from "node:child_process";
import { Config, ConfigProvider, Effect, Schema } from "effect";
import { z } from "zod";

export const stackName = "AgentesChat";
export const boatEnabled = Config.Literals(["true", "false"], "BOAT_ENABLED").pipe(Config.withDefault("false"));

export function checkout() {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  return {
    revision: git("rev-parse", "--verify", "HEAD"),
    dirty: git("status", "--porcelain", "--untracked-files=normal") !== "",
  };
}

export function deployment({ stage, dev, revision }: { stage: string; dev: boolean; revision: string }) {
  return Effect.gen(function* () {
    if (dev && stage === "prod") throw new Error("Local development cannot use the prod stage");
    if (!dev && stage !== "prod") throw new Error("Use --stage prod for production");
    const origin = Config.String("PUBLIC_URL");
    const raw = yield* dev ? origin.pipe(Config.withDefault("http://localhost:1337")) : origin;
    const url = URL.parse(raw);
    if (!url || (raw !== url.origin && raw !== `${url.origin}/`) || !["http:", "https:"].includes(url.protocol)) {
      throw new Error("PUBLIC_URL must be a canonical HTTP(S) origin without a path, credentials, query, or fragment");
    }
    if (
      !dev &&
      (url.protocol !== "https:" ||
        url.port ||
        !z.regexes.domain.test(url.hostname) ||
        /(^|\.)workers\.dev$/.test(url.hostname))
    ) {
      throw new Error("PUBLIC_URL must use HTTPS on a custom domain without a port");
    }
    const enabled = yield* boatEnabled;
    const network = yield* Config.Literals(["deny", "standard"], "BOAT_NETWORK").pipe(Config.withDefault("deny"));
    if (dev && enabled === "true") throw new Error("BOAT_ENABLED cannot be true in local development");
    return {
      main: "./src/index.ts",
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      domain: dev ? undefined : url.hostname,
      workersDev: false,
      dev: dev ? { port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), strictPort: true } : undefined,
      crons: ["*/5 * * * *"],
      assets: {
        directory: "../web/dist",
        notFoundHandling: "single-page-application" as const,
        runWorkerFirst: ["/api", "/api/*"],
      },
      env: {
        PUBLIC_URL: url.origin,
        SOURCE_URL: `https://github.com/EduSantosBrito/agentes-chat/tree/${revision}`,
        BOAT_ENABLED: enabled,
        BOAT_NETWORK: network,
      },
    };
  });
}

type Source = ConfigProvider.ConfigProvider;

export function productionConfig({ shell, app, boat }: { shell: Source; app: Source; boat?: Source }) {
  return ConfigProvider.make((path) => {
    switch (path[0]) {
      case "AGENTES_SECRET":
      case "OWNER_CLAIM_SHA256":
      case "ALCHEMY_STATE_PASSPHRASE":
        return app.load(path);
      case "BOAT_API_KEY":
        return boat?.load(path) ?? Effect.succeed(undefined);
      default:
        return shell.load(path);
    }
  });
}

const longSecret = Schema.Redacted(Schema.String.check(Schema.isMinLength(32)));
export const statePassphrase = Config.schema(longSecret, "ALCHEMY_STATE_PASSPHRASE");

export function workerSecrets(enabled: "true" | "false") {
  return Effect.gen(function* () {
    const auth = yield* Config.schema(longSecret, "AGENTES_SECRET");
    const claim = yield* Config.schema(
      Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
      "OWNER_CLAIM_SHA256",
    );
    return {
      AGENTES_SECRET: auth,
      OWNER_CLAIM_SHA256: claim,
      ...(enabled === "true"
        ? {
            BOAT_API_KEY: yield* Config.schema(
              Schema.Redacted(Schema.String.check(Schema.isPattern(/^\S+$/))),
              "BOAT_API_KEY",
            ),
          }
        : {}),
    };
  });
}
