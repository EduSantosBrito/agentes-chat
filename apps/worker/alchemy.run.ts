import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import { ConfigProvider, Effect, Layer } from "effect";
import {
  boatEnabled,
  checkout,
  deployment,
  productionConfig,
  stackName,
  statePassphrase,
  stateStoreName,
  workerSecrets,
} from "./src/deployment";
import type { TeamLive } from "./src/live";

function vault(path: string) {
  const secrets = Infisical.Secrets({
    project: "agentes-chat",
    environment: "prod",
    path,
    includeImports: false,
    recursive: false,
  });
  return ConfigProvider.ConfigProvider.pipe(Effect.provide(secrets.layer));
}

const production = ConfigProvider.layer(
  Effect.gen(function* () {
    const shell = ConfigProvider.fromEnv({ preserveEmptyStrings: true });
    const enabled = yield* boatEnabled.pipe(Effect.provideService(ConfigProvider.ConfigProvider, shell));
    return productionConfig({
      shell,
      app: yield* vault("/app"),
      boat: enabled === "true" ? yield* vault("/app/boat") : undefined,
    });
  }),
);

const state = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Alchemy.Stage) !== "prod") return Alchemy.localState();
    return Cloudflare.state({ workerName: stateStoreName }).pipe(
      Layer.provide(passphraseEncryption({ passphrase: statePassphrase })),
      Layer.orDie,
    );
  }),
);

const worker = Effect.gen(function* () {
  const { dev } = yield* Alchemy.AlchemyContext;
  const stage = yield* Alchemy.Stage;
  const { revision, dirty } = checkout();
  const options = yield* deployment({ stage, dev, revision });
  if (!dev && dirty) throw new Error("Deploy from a clean checkout of the published revision");
  const secrets = yield* workerSecrets(options.env.BOAT_ENABLED);
  return yield* Cloudflare.Worker("Worker", {
    ...options,
    env: {
      ...options.env,
      ...secrets,
      DB: Cloudflare.D1.Database("DB", { migrations: "./migrations" }),
      FILES: Cloudflare.R2.Bucket("FILES", { publicAccess: false }),
      LIVE: Cloudflare.DurableObject<TeamLive>("LIVE", { className: "TeamLive" }),
    },
  }).pipe(Alchemy.RemovalPolicy.protect(!dev));
});

export type WorkerEnv = Cloudflare.InferEnv<typeof worker>;

export default Alchemy.Stack(
  stackName,
  {
    providers: Cloudflare.providers(),
    state,
    secrets: ({ stage, alchemyContext }) => {
      if (alchemyContext.dev) {
        if (stage === "prod") throw new Error("Local development cannot use the prod stage");
        return Alchemy.Secrets.DotEnv();
      }
      const noShell = Alchemy.Secrets.ProcessEnv({ disabled: true });
      // Alchemy discovers profile providers without running a deployment stage.
      return stage === "prod" ? [noShell, production] : noShell;
    },
  },
  Effect.gen(function* () {
    const app = yield* worker;
    return { url: app.url };
  }),
);
