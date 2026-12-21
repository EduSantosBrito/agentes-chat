import { readAssets } from "@alchemy.run/cloudflare/Workers/Assets";
import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import * as BunServices from "@effect/platform-bun/BunServices";
import { ConfigProvider, Effect } from "effect";
import { checkout, deployment, stackName } from "../src/deployment";

const check = Effect.gen(function* () {
  const { revision, dirty } = checkout();
  const options = yield* deployment({ stage: "prod", dev: false, revision });
  const { manifest } = yield* readAssets(options.assets);
  if (!manifest["/index.html"]) throw new Error("Build the web client before checking the release");
  const bundler = yield* WorkerBundle;
  const { files } = yield* bundler.build({
    id: "Worker",
    main: options.main,
    compatibility: options.compatibility,
    stack: { name: stackName, stage: "prod" },
    entry: { kind: "external" },
    extraOptions: undefined,
  });
  const bytes = files
    .filter((file) => !file.path.endsWith(".map"))
    .reduce((total, file) => total + Buffer.byteLength(file.content), 0);
  if (bytes > 64 * 1024 * 1024) throw new Error("Worker exceeds the 64 MiB uncompressed bundle limit");
  process.stdout.write(
    `Offline check: ${options.env.PUBLIC_URL}, Boat enabled: ${options.env.BOAT_ENABLED}, network: ${options.env.BOAT_NETWORK}\n` +
      `Worker: ${bytes} bytes, static assets: ${Object.keys(manifest).length}\n` +
      `Source: ${options.env.SOURCE_URL}\n`,
  );
  if (dirty) process.stderr.write("Local changes detected. Production requires a clean checkout.\n");
});

await Effect.runPromise(
  check.pipe(
    Effect.provide(BunServices.layer),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
  ),
);
