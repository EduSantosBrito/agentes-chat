import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Redacted } from "effect";
import { deployment, productionConfig, statePassphrase, workerSecrets } from "../src/deployment";

const prod = { stage: "prod", dev: false, revision: "a".repeat(40) };
const url = "https://chat.georankup.com";
const auth = {
  AGENTES_SECRET: "a".repeat(48),
  OWNER_CLAIM_SHA256: "b".repeat(64),
  OWNER_EMAIL: "nilo@example.com",
  ALCHEMY_STATE_PASSPHRASE: "c".repeat(48),
};
const source = (env: Record<string, string>) => ConfigProvider.fromEnv({ env, preserveEmptyStrings: true });

function run<A, E>(effect: Effect.Effect<A, E>, provider: ConfigProvider.ConfigProvider) {
  return Effect.runSync(effect.pipe(Effect.provideService(ConfigProvider.ConfigProvider, provider)));
}

test("production serves only its own domain and links to the checkout, not a configurable branch", () => {
  const allowed: Record<string, string>[] = [{}, { PUBLIC_URL: url }, { PUBLIC_URL: `${url}/` }];
  for (const env of allowed) {
    const options = run(deployment(prod), source({ ...env, SOURCE_URL: "https://example.com/main" }));
    expect(options.domain).toBe("chat.georankup.com");
    expect(options.workersDev).toBe(false);
    expect(options.env.PUBLIC_URL).toBe(url);
    expect(options.env.SOURCE_URL).toBe(`https://github.com/EduSantosBrito/agentes-chat/tree/${prod.revision}`);
    expect(options.crons).toEqual(["*/5 * * * *"]);
  }
});

test("production rejects a configured origin that is not its own domain", () => {
  for (const raw of [
    "",
    "https://chat.example.com",
    "https://georankup.com",
    `${url}.example.com`,
    "http://chat.georankup.com",
    "https://name:password@chat.georankup.com",
    `${url}/api`,
    `${url}?query`,
    `${url}#hash`,
    `${url}:1337`,
    "https://chat.workers.dev",
    "http://localhost:1337",
  ]) {
    expect(() => run(deployment(prod), source({ PUBLIC_URL: raw }))).toThrow("PUBLIC_URL");
  }
});

test("local development listens on the advertised port and cannot use production or launch VMs", () => {
  const local = { ...prod, stage: "dev", dev: true };
  const options = run(deployment(local), source({ BOAT_API_KEY: "unused" }));
  expect(options.domain).toBeUndefined();
  expect(options.env.PUBLIC_URL).toBe("http://localhost:1337");
  expect(options.dev).toEqual({ port: 1337, strictPort: true });
  expect(options.env.BOAT_ENABLED).toBe("false");
  expect(() => run(deployment(local), source({ BOAT_ENABLED: "true" }))).toThrow("BOAT_ENABLED");
  expect(() => run(deployment({ ...prod, dev: true }), source({ PUBLIC_URL: url }))).toThrow("stage");
  expect(() => run(deployment({ ...prod, stage: "dev" }), source({ PUBLIC_URL: url }))).toThrow("stage");
});

test("a missing Infisical secret fails closed even when the shell supplies valid application and state keys", () => {
  const shell = source({ ...auth, PUBLIC_URL: url, BOAT_API_KEY: "shell" });
  const missing = productionConfig({ shell, app: source({}) });
  expect(() => run(workerSecrets("false"), missing)).toThrow("AGENTES_SECRET");
  expect(() => run(statePassphrase, missing)).toThrow("ALCHEMY_STATE_PASSPHRASE");
  const configured = productionConfig({
    shell,
    app: source({ ...auth, AGENTES_SECRET: "d".repeat(48), BOAT_API_KEY: "wrong-folder" }),
  });
  expect(Redacted.value(run(workerSecrets("false"), configured).AGENTES_SECRET)).toBe("d".repeat(48));
  expect(() => run(workerSecrets("true"), configured)).toThrow("BOAT_API_KEY");
});

test("only an explicit opt-in binds the Boat secret, and the secret folder cannot enable itself", () => {
  const app = source({ ...auth, BOAT_ENABLED: "true", PUBLIC_URL: "https://other.example.com" });
  const boat = source({ BOAT_API_KEY: "vm-service-key" });
  const config = (env: Record<string, string>) =>
    productionConfig({ app, boat, shell: source({ PUBLIC_URL: url, ...env }) });
  for (const provider of [config({}), config({ BOAT_ENABLED: "false" })]) {
    const options = run(deployment(prod), provider);
    expect(options.env.PUBLIC_URL).toBe(url);
    expect(options.env.BOAT_ENABLED).toBe("false");
    expect(run(workerSecrets(options.env.BOAT_ENABLED), provider)).not.toHaveProperty("BOAT_API_KEY");
  }
  expect(() => run(deployment(prod), config({ BOAT_ENABLED: "yes" }))).toThrow("BOAT_ENABLED");
  const provider = config({ BOAT_ENABLED: "true" });
  const options = run(deployment(prod), provider);
  expect(options.env.BOAT_ENABLED).toBe("true");
  const secrets = run(workerSecrets(options.env.BOAT_ENABLED), provider);
  expect(secrets.BOAT_API_KEY && Redacted.value(secrets.BOAT_API_KEY)).toBe("vm-service-key");
  expect(JSON.stringify(secrets)).not.toContain("vm-service-key");
});

test("standard VM networking requires an explicit deployment setting and cannot enable Boat", () => {
  const app = source({ ...auth, BOAT_NETWORK: "standard" });
  const provider = productionConfig({ app, shell: source({ PUBLIC_URL: url, BOAT_ENABLED: "true" }) });
  expect(run(deployment(prod), provider).env.BOAT_NETWORK).toBe("deny");
  const standard = { PUBLIC_URL: url, BOAT_NETWORK: "standard" };
  const enabled = run(deployment(prod), source({ ...standard, BOAT_ENABLED: "true" }));
  expect(enabled.env.BOAT_NETWORK).toBe("standard");
  expect(run(deployment(prod), source(standard)).env.BOAT_ENABLED).toBe("false");
  expect(() => run(deployment(prod), source({ PUBLIC_URL: url, BOAT_ENABLED: "true", BOAT_NETWORK: "auto" }))).toThrow(
    "BOAT_NETWORK",
  );
});

test("an invalid claim digest fails without printing the input", () => {
  const invalid = source({ ...auth, OWNER_CLAIM_SHA256: "private-token-instead-of-a-digest" });
  const load = () => run(workerSecrets("false"), invalid);
  expect(load).toThrow("OWNER_CLAIM_SHA256");
  expect(load).not.toThrow(/private-token/);
});

test("the owner's email comes only from Infisical, normalized and hidden", () => {
  const { OWNER_EMAIL: _, ...others } = auth;
  const load = (app: Record<string, string>) =>
    run(workerSecrets("false"), productionConfig({ shell: source(auth), app: source({ ...others, ...app }) }));
  expect(() => load({})).toThrow("OWNER_EMAIL");
  const secrets = load({ OWNER_EMAIL: " Ana@Example.com\n" });
  expect(Redacted.value(secrets.OWNER_EMAIL)).toBe("ana@example.com");
  expect(JSON.stringify(secrets)).not.toContain("ana@example.com");
});

test("an invalid owner email fails without printing the input, in local development too", () => {
  for (const raw of ["", "private-name", "ana@example.com,private-name@example.com", "private-name@example"]) {
    const load = () => run(workerSecrets("false"), source({ ...auth, OWNER_EMAIL: raw }));
    expect(load).toThrow("OWNER_EMAIL");
    expect(load).not.toThrow(/private-name/);
  }
});
