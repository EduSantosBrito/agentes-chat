import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { passphraseEncryption } from "alchemy/State/PassphraseEncryption";
import { ConfigProvider, Effect, Layer } from "effect";
import {
  checkout,
  deployment,
  productionConfig,
  stackName,
  statePassphrase,
  stateStoreName,
  workerSecrets,
} from "./src/deployment";
import type { TeamLive } from "./src/live";

const production = ConfigProvider.layer(
  Effect.suspend(() => productionConfig(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))),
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
  const secrets = yield* workerSecrets({ dev, boatEnabled: options.env.BOAT_ENABLED });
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

export type WorkerEnv = Cloudflare.InferEnv<typeof worker> & { BOAT_API_KEY?: string };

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
