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
const production = (env: Record<string, string>) => Effect.runSync(productionConfig(source(env)));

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

test("production stops when a secret is missing, empty, or malformed, without printing the input", () => {
  for (const name of ["AGENTES_SECRET", "OWNER_CLAIM_SHA256", "OWNER_EMAIL", "ALCHEMY_STATE_PASSPHRASE"] as const) {
    const { [name]: _, ...others } = auth;
    expect(() => production(others)).toThrow(name);
    // GitHub passes a missing secret as an empty value.
    expect(() => production({ ...others, [name]: "" })).toThrow(name);
    const malformed = () => production({ ...others, [name]: "private-value" });
    expect(malformed).toThrow(name);
    expect(malformed).not.toThrow(/private-value/);
  }
});

test("the Worker gets only its own three secrets, hidden, and never a deployment credential", () => {
  const provider = production({
    ...auth,
    OWNER_EMAIL: " Ana@Example.com\n",
    CLOUDFLARE_API_TOKEN: "cloudflare-token",
    CLOUDFLARE_ACCOUNT_ID: "cloudflare-account",
  });
  const { env } = run(deployment(prod), provider);
  const secrets = run(workerSecrets({ dev: false, boatEnabled: env.BOAT_ENABLED }), provider);
  expect(Object.keys(env).sort()).toEqual(["BOAT_ENABLED", "BOAT_NETWORK", "PUBLIC_URL", "SOURCE_URL"]);
  expect(Object.keys(secrets).sort()).toEqual(["AGENTES_SECRET", "OWNER_CLAIM_SHA256", "OWNER_EMAIL"]);
  expect(Redacted.value(secrets.AGENTES_SECRET)).toBe(auth.AGENTES_SECRET);
  expect(Redacted.value(secrets.OWNER_CLAIM_SHA256)).toBe(auth.OWNER_CLAIM_SHA256);
  expect(Redacted.value(secrets.OWNER_EMAIL)).toBe("ana@example.com");
  expect(Redacted.value(run(statePassphrase, provider))).toBe(auth.ALCHEMY_STATE_PASSPHRASE);
  const printed = JSON.stringify(secrets);
  for (const value of [auth.AGENTES_SECRET, auth.OWNER_CLAIM_SHA256, "ana@example.com"]) {
    expect(printed).not.toContain(value);
  }
});

test("production binds the optional Boat key without turning on remote command jobs", () => {
  const load = (env: Record<string, string>) => {
    const provider = production({ ...auth, ...env });
    const { BOAT_ENABLED } = run(deployment(prod), provider).env;
    return { BOAT_ENABLED, secrets: run(workerSecrets({ dev: false, boatEnabled: BOAT_ENABLED }), provider) };
  };
  const absent: Record<string, string>[] = [{}, { BOAT_API_KEY: "" }];
  for (const env of absent) {
    const { BOAT_ENABLED, secrets } = load(env);
    expect(BOAT_ENABLED).toBe("false");
    expect(secrets).not.toHaveProperty("BOAT_API_KEY");
    expect(() => load({ ...env, BOAT_ENABLED: "true" })).toThrow("BOAT_API_KEY");
  }
  for (const enabled of ["false", "true"] as const) {
    const { BOAT_ENABLED, secrets } = load({ BOAT_ENABLED: enabled, BOAT_API_KEY: "vm-service-key" });
    expect(BOAT_ENABLED).toBe(enabled);
    expect(secrets.BOAT_API_KEY && Redacted.value(secrets.BOAT_API_KEY)).toBe("vm-service-key");
    expect(JSON.stringify(secrets)).not.toContain("vm-service-key");
  }
  expect(() => production({ ...auth, BOAT_ENABLED: "yes" })).toThrow("BOAT_ENABLED");
});

test("a malformed Boat key stops production without printing it, even with remote command jobs off", () => {
  for (const BOAT_API_KEY of [" ", "private-key value", "private-key\n", "private-key\u00e9"]) {
    for (const BOAT_ENABLED of ["false", "true"]) {
      const load = () => production({ ...auth, BOAT_ENABLED, BOAT_API_KEY });
      expect(load).toThrow("BOAT_API_KEY");
      expect(load).not.toThrow(/private-key/);
    }
  }
});

test("local development never receives the Boat key", () => {
  for (const BOAT_API_KEY of ["", "vm-service-key", "not valid"]) {
    const secrets = run(workerSecrets({ dev: true, boatEnabled: "false" }), source({ ...auth, BOAT_API_KEY }));
    expect(Object.keys(secrets).sort()).toEqual(["AGENTES_SECRET", "OWNER_CLAIM_SHA256", "OWNER_EMAIL"]);
  }
});

test("standard VM networking requires an explicit deployment setting and cannot enable Boat", () => {
  expect(run(deployment(prod), source({ PUBLIC_URL: url, BOAT_ENABLED: "true" })).env.BOAT_NETWORK).toBe("deny");
  const standard = { PUBLIC_URL: url, BOAT_NETWORK: "standard" };
  const enabled = run(deployment(prod), source({ ...standard, BOAT_ENABLED: "true" }));
  expect(enabled.env.BOAT_NETWORK).toBe("standard");
  expect(run(deployment(prod), source(standard)).env.BOAT_ENABLED).toBe("false");
  expect(() => run(deployment(prod), source({ PUBLIC_URL: url, BOAT_ENABLED: "true", BOAT_NETWORK: "auto" }))).toThrow(
    "BOAT_NETWORK",
  );
});

test("an invalid owner email fails without printing the input, in local development too", () => {
  for (const raw of ["", "private-name", "ana@example.com,private-name@example.com", "private-name@example"]) {
    for (const dev of [true, false]) {
      const load = () => run(workerSecrets({ dev, boatEnabled: "false" }), source({ ...auth, OWNER_EMAIL: raw }));
      expect(load).toThrow("OWNER_EMAIL");
      expect(load).not.toThrow(/private-name/);
    }
  }
});
