import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const secrets = {
  AGENTES_SECRET: "private-auth",
  OWNER_EMAIL: "private-owner@example.com",
  OWNER_CLAIM_SHA256: "private-digest",
  ALCHEMY_STATE_PASSPHRASE: "private-passphrase",
};
const cloudflare = { CLOUDFLARE_API_TOKEN: "private-token", CLOUDFLARE_ACCOUNT_ID: "private-account" };
const complete = ["DB", "FILES", "Worker"].map((name) => `AgentesChat/prod/${name}`).join("\n");

let dir: string;

// Stands in for Alchemy's CLI: records each command with the application secrets it received, and never uses the network.
const fakeBun = `#!/usr/bin/env bash
received=()
for name in ${[...Object.keys(secrets), "BOAT_API_KEY"].join(" ")}; do [ -z "\${!name:-}" ] || received+=("$name"); done
echo "$* | \${received[*]}" >>"$CALLS"
case " $* " in
  *" state list "*) [ -n "\${STATE:-}" ] || exit 1; echo "$STATE" ;;
esac
`;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "deploy-"));
  await writeFile(join(dir, "bun"), fakeBun);
  await chmod(join(dir, "bun"), 0o755);
});
afterAll(() => rm(dir, { recursive: true }));

async function deploy(env: Record<string, string>) {
  const calls = join(dir, "calls");
  await writeFile(calls, "");
  const result = Bun.spawnSync(["bash", join(import.meta.dir, "../scripts/deploy.sh")], {
    env: { PATH: `${dir}:/usr/bin:/bin`, CALLS: calls, INITIAL_DEPLOY: "false", ...secrets, ...cloudflare, ...env },
  });
  const output = result.stdout.toString() + result.stderr.toString();
  expect(output).not.toContain("private-");
  const commands = (await readFile(calls, "utf8")).split("\n").filter(Boolean);
  return { exitCode: result.exitCode, output, commands };
}

test("a release lists the state without application secrets, then deploys with them", async () => {
  const { exitCode, commands } = await deploy({ STATE: complete });
  expect(exitCode).toBe(0);
  expect(commands).toHaveLength(2);
  expect(commands[0]).toMatch(/state list .*--env-file \/dev\/null .*\| $/);
  expect(commands[1]).toMatch(/ deploy --stage prod --yes --no-input \| /);
  expect(commands[1]).toEndWith(`| ${Object.keys(secrets).join(" ")}`);
});

test("an unreadable or incomplete state store stops the release before the deploy", async () => {
  const missing = complete.split("\n").map((record) => complete.replace(record, `${record}2`));
  for (const STATE of ["", ...missing]) {
    const { exitCode, output, commands } = await deploy({ STATE });
    expect(exitCode).toBe(1);
    expect(output).toContain("Refusing to deploy");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain(" state list ");
  }
});

test("only an explicit first installation skips the state check", async () => {
  const first = await deploy({ INITIAL_DEPLOY: "true" });
  expect(first.exitCode).toBe(0);
  expect(first.commands).toHaveLength(1);
  expect(first.commands[0]).toContain(" deploy --stage prod ");
  expect(await deploy({ INITIAL_DEPLOY: "yes" })).toMatchObject({ exitCode: 1, commands: [] });
});

test("a missing credential stops even a first installation before any command, naming only the variable", async () => {
  for (const name of Object.keys({ ...secrets, ...cloudflare })) {
    const { exitCode, output, commands } = await deploy({ INITIAL_DEPLOY: "true", [name]: "" });
    expect(exitCode).toBe(1);
    expect(output).toContain(name);
    expect(commands).toEqual([]);
  }
});

test("the optional Boat key never blocks a release, and only the deploy receives it", async () => {
  for (const BOAT_API_KEY of ["", "private-boat-key"]) {
    const { exitCode, commands } = await deploy({ STATE: complete, BOAT_API_KEY });
    expect(exitCode).toBe(0);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatch(/ state list .*\| $/);
    expect(commands[1]).toEndWith(`| ${Object.keys(secrets).join(" ")}${BOAT_API_KEY && " BOAT_API_KEY"}`);
    expect(commands.join()).not.toContain("private-");
  }
});

test("only the workflow's deploy step reads secrets, and no job can request an OIDC token", async () => {
  type Job = {
    permissions?: unknown;
    env?: Record<string, string>;
    steps: { name?: string; env?: Record<string, string> }[];
  };
  const text = await readFile(join(import.meta.dir, "../../../.github/workflows/workspace.yml"), "utf8");
  const workflow = Bun.YAML.parse(text) as { permissions: unknown; jobs: Record<string, Job> };
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.jobs.verify?.permissions).toBeUndefined();
  expect(workflow.jobs.deploy?.permissions).toEqual({ contents: "read" });
  const step = workflow.jobs.deploy?.steps.find(({ name }) => name === "Deploy");
  for (const name of [...Object.keys(secrets), "CLOUDFLARE_API_TOKEN", "BOAT_API_KEY"]) {
    expect(step?.env?.[name]).toBe(`\${{ secrets.${name} }}`);
  }
  expect(step?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(`\${{ vars.CLOUDFLARE_ACCOUNT_ID }}`);
  expect(workflow.jobs.deploy?.env).toEqual({ BOAT_ENABLED: "false", BOAT_NETWORK: "deny" });
  expect(step?.env).not.toHaveProperty("BOAT_ENABLED");
  expect(JSON.stringify(workflow).match(/\bsecrets\s*(?:\.|\[)/gi)).toHaveLength(Object.keys(secrets).length + 2);
});
