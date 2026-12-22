import { execFileSync } from "node:child_process";
import { Config, ConfigProvider, Effect, Redacted, Schema } from "effect";
import { emailAddress } from "./email";

export const stackName = "AgentesChat";
// Not Alchemy's default store, which the account's other projects may share.
export const stateStoreName = "agentes-chat-state";
const productionUrl = "https://chat.georankup.com";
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
    const raw = yield* Config.String("PUBLIC_URL").pipe(
      Config.withDefault(dev ? "http://localhost:1337" : productionUrl),
    );
    const url = URL.parse(raw);
    if (!url || (raw !== url.origin && raw !== `${url.origin}/`) || !["http:", "https:"].includes(url.protocol)) {
      throw new Error("PUBLIC_URL must be a canonical HTTP(S) origin without a path, credentials, query, or fragment");
    }
    if (!dev && url.origin !== productionUrl) {
      throw new Error(`Production serves only ${productionUrl}. Unset PUBLIC_URL or set it to that origin`);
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

const longSecret = Schema.Redacted(Schema.String.check(Schema.isMinLength(32)));
export const statePassphrase = Config.schema(longSecret, "ALCHEMY_STATE_PASSPHRASE");

const boatApiKey = Config.schema(
  Schema.Redacted(Schema.String.check(Schema.isPattern(/^[\x21-\x7e]+$/))),
  "BOAT_API_KEY",
);

/** Agent chat works only with this key. Remote command jobs cannot start without it, so there it is required. */
function productionBoatKey(boatEnabled: "true" | "false") {
  return Effect.gen(function* () {
    // GitHub passes a missing secret as an empty value.
    const raw = yield* Config.String("BOAT_API_KEY").pipe(Config.withDefault(""));
    return boatEnabled === "true" || raw !== "" ? yield* boatApiKey : undefined;
  });
}

/** Local development never gets the Boat key, even when `.env` has one. */
export function workerSecrets({ dev, boatEnabled }: { dev: boolean; boatEnabled: "true" | "false" }) {
  return Effect.gen(function* () {
    const auth = yield* Config.schema(longSecret, "AGENTES_SECRET");
    const claim = yield* Config.schema(
      Schema.Redacted(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
      "OWNER_CLAIM_SHA256",
    );
    const owner = yield* Config.schema(Schema.Redacted(Schema.String), "OWNER_EMAIL");
    const email = emailAddress.safeParse(Redacted.value(owner).trim());
    if (!email.success) throw new Error("OWNER_EMAIL must be one valid email address");
    const boatKey = dev ? undefined : yield* productionBoatKey(boatEnabled);
    return {
      AGENTES_SECRET: auth,
      OWNER_CLAIM_SHA256: claim,
      OWNER_EMAIL: Redacted.make(email.data),
      ...(boatKey ? { BOAT_API_KEY: boatKey } : {}),
    };
  });
}

/** Production reads only the process environment. Every secret is checked here, before Alchemy opens the state store. */
export function productionConfig(shell: ConfigProvider.ConfigProvider) {
  return Effect.gen(function* () {
    yield* workerSecrets({ dev: false, boatEnabled: yield* boatEnabled });
    yield* statePassphrase;
    return shell;
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, shell));
}
