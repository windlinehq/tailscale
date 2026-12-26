import { expect, test } from "bun:test";
import { cp, mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPluginCliHost, startCore } from "@windline/core";
import { inspect, status } from "../src/serve";
import { address, port, target } from "../src/routes";
import manifest from "../windline.json";

const https = { mode: "https", localPort: 3000, tailnetPort: 443 } as const;
const host = "host.example.ts.net";

test("ports are explicit decimal integers and targets stay on loopback", () => {
  for (const bad of ["", "0", "65536", "-1", "3e3", "0x50", "10.0", " 300", "42/foo", "3000;echo"]) {
    expect(port(bad)).toBeUndefined();
  }
  expect(port("1")).toBe(1);
  expect(port("65535")).toBe(65535);
  expect(target(https)).toBe("http://127.0.0.1:3000");
  expect(address(https, host)).toBe("https://" + host);
});

test("active requires the target and access to match on the same foreground listener", () => {
  const key = host + ":443";
  const listener = {
    TCP: { 443: { HTTPS: true } },
    Web: { [key]: { Handlers: { "/": { Proxy: target(https) } } } },
  };
  const foreground = { Foreground: { test: listener } };
  const state = (...args: Parameters<typeof inspect>) => inspect(...args).state;
  expect(state({}, https, host)).toBe("inactive");
  expect(state(listener, https, host)).toBe("occupied");
  expect(state(foreground, https, host)).toBe("active");
  expect(state(foreground, { ...https, localPort: 3001 }, host)).toBe("occupied");
  expect(state({ ...foreground, AllowFunnel: { [key]: true } }, https, host)).toBe("occupied");
  expect(state({ AllowFunnel: { "other.example.ts.net:443": true } }, https, host)).toBe("occupied");
  const publicRoute = { ...https, access: "funnel" } as const;
  const shared = { Foreground: { test: { ...listener, AllowFunnel: { [key]: true } } } };
  expect(inspect(shared, publicRoute, host)).toEqual({ state: "active", liveAccess: "funnel" });
  expect(inspect(shared, https, host)).toEqual({ state: "occupied", liveAccess: "funnel" });
  expect(inspect(foreground, publicRoute, host)).toEqual({ state: "occupied", liveAccess: "serve" });
  expect(state({ ...foreground, AllowFunnel: { [key]: true } }, publicRoute, host)).toBe("occupied");
  expect(state({ Foreground: { test: { ...listener, AllowFunnel: { ["other:443"]: true } } } }, publicRoute, host)).toBe("occupied");
  expect(state({ TCP: { 443: { TCPForward: "127.0.0.1:3000" } } }, https, host)).toBe("occupied");
});

async function install(home: string) {
  const dir = join(home, "plugins", manifest.name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "windline.json"), JSON.stringify(manifest));
  await cp(join(import.meta.dir, "../src"), join(dir, "src"), { recursive: true });
  return join(home, "config.toml");
}

const output: string[] = [];
const io = { out(line: string) { output.push(line); }, err(line: string) { output.push(line); } };
const cli = createPluginCliHost({ interactive: false, io });

test("a standalone install serves nothing and setup asks for both ports before saving", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-ts-"));
  const config = await install(tmp.path);
  const core = await startCore({ home: tmp.path });
  try {
    expect(core.rejected).toEqual([]);
    const run = (...args: string[]) => core.runPlugin(manifest.name, args, cli);
    expect(await run("--help")).toBe(0);
    expect(output.at(-1)).toContain("setup");
    expect(await run("status", "--json")).toBe(0);
    expect(output.at(-1)).toBe("[]");
    expect(await run("setup")).toBe(2);
    expect(await run("setup", "tcp", "9000", "3333")).toBe(2);
    expect(await run("setup", "https", "0", "443", "--yes")).toBe(2);
    expect(await run("setup", "https", "3000", "--yes")).toBe(2);
    const before = await readFile(config, "utf8");
    const answers = ["3000", "443", "3000", "443"];
    let confirm = false;
    const terminal = createPluginCliHost({ io, interactive: true, prompts: {
      async select(_, choices) { return choices[0].value; },
      async multiselect() { throw new Error("Unexpected multiselect"); },
      async password() { throw new Error("Unexpected password"); },
      async text(_, options) {
        expect(options?.defaultValue).toBeUndefined();
        expect(options?.initialValue).toBeUndefined();
        return answers.shift()!;
      },
      async confirm(question, initial) {
        expect(question).toContain("127.0.0.1:3000");
        expect(question).toContain("443");
        expect(initial).toBe(false);
        return confirm;
      },
    } });
    expect(await core.runPlugin(manifest.name, ["setup"], terminal)).toBe(0);
    expect(await readFile(config, "utf8")).toBe(before);
    confirm = true;
    expect(await core.runPlugin(manifest.name, ["setup"], terminal)).toBe(0);
    const saved = async () => (Bun.TOML.parse(await readFile(config, "utf8")) as Record<string, { routes: unknown }>)[manifest.name].routes;
    expect(await saved()).toEqual([{ ...https, access: "serve" }]);
    expect(await run("setup", "tcp", "7000", "9000", "--yes")).toBe(0);
    expect(await run("setup", "tcp", "7001", "9000", "--yes")).toBe(0);
    expect(await saved()).toEqual([{ ...https, access: "serve" }, { mode: "tcp", access: "serve", localPort: 7001, tailnetPort: 9000 }]);
    expect(await run("remove", "9000", "--yes")).toBe(0);
    expect(await saved()).toEqual([{ ...https, access: "serve" }]);
    expect(await run("remove", "443", "--yes")).toBe(0);
    expect(await saved()).toEqual([]);
  } finally { await core.stop(); }
});

test("Core rejects duplicate listeners, missing targets and invalid ports before starting Serve", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-ts-"));
  const config = await install(tmp.path);
  const valid = '{ mode = "https", tailnetPort = 443, localPort = 3000 }';
  for (const invalid of [valid + ", " + valid, valid.replace(", localPort = 3000", ""), valid.replace("3000", "65536"), valid.replace("https", "funnel"), valid.replace("443", '9999, access = "funnel"'), valid.replace("443", '443, access = "invalid"')]) {
    await writeFile(config, `[${manifest.name}]\nroutes = [${invalid}]\n`);
    const core = await startCore({ home: tmp.path, cliInvocation: true, log() {} });
    try { expect(core.rejected.map(r => r.name)).toEqual([manifest.name]); }
    finally { await core.stop(); }
  }
});

test("a missing Tailscale CLI leaves setup and removal usable", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-ts-"));
  const config = await install(tmp.path);
  await writeFile(config, '[windline-tailscale]\nroutes = [{mode="tcp",localPort=3000,tailnetPort=3000}]\n');
  const oldPath = process.env.PATH;
  process.env.PATH = tmp.path;
  try {
    expect(Bun.which("tailscale", { PATH: process.env.PATH })).toBeNull();
    await expect(status([https])).rejects.toThrow("Install Tailscale");
    const core = await startCore({ home: tmp.path, cliInvocation: true });
    try {
      expect(core.rejected).toEqual([]);
      expect(await core.runPlugin(manifest.name, ["remove", "3000", "--yes"], cli)).toBe(0);
      expect(await core.runPlugin(manifest.name, ["setup", "tcp", "3300", "3300", "--yes"], cli)).toBe(0);
    } finally { await core.stop(); }
  } finally { process.env.PATH = oldPath; }
});

// Keep the subprocess test on POSIX, where a temporary executable can use a
// shebang. Give the process only this directory so it cannot use a real daemon.
test.skipIf(process.platform === "win32")("Core owns just its foreground routes across reload, disable and partial startup failure", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-ts-"));
  const config = await install(tmp.path);
  const local = join(tmp.path, "tailscale");
  await writeFile(local, `#!${process.execPath}\n` + await readFile(join(import.meta.dir, "fake-cli.js"), "utf8"), { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = tmp.path;
  const trace = join(tmp.path, "trace");
  try {
    expect(Bun.which("tailscale", { PATH: process.env.PATH })).toBe(local);
    const home = tmp.path;
    const original = '[windline-tailscale]\nroutes = [{mode="https",localPort=3000,tailnetPort=443},{mode="tcp",localPort=3333,tailnetPort=5555}]\n';
    await writeFile(config, original);
    const offline = await startCore({ home, cliInvocation: true });
    try {
      expect(offline.rejected).toEqual([]);
      expect(await offline.runPlugin(manifest.name, ["help", "setup"], cli)).toBe(0);
      expect(await Bun.file(trace).exists()).toBe(false);
    } finally { await offline.stop(); }
    const core = await startCore({ home, log() {} });
    const sessions = async () => (await readFile(trace, "utf8")).trim().split("\n");
    try {
      expect(core.rejected).toEqual([]);
      expect(await core.runPlugin(manifest.name, ["status", "--json"], cli)).toBe(0);
      expect(JSON.parse(output.at(-1)!)).toEqual([
        { ...https, access: "serve", liveAccess: "serve", state: "active", address: "https://" + host, target: target(https) },
        { mode: "tcp", access: "serve", liveAccess: "serve", state: "active", localPort: 3333, tailnetPort: 5555,
          address: "tcp://" + host + ":5555", target: "tcp://127.0.0.1:3333" },
      ]);
      const change = async (access: string) => {
        expect(await core.runPlugin(manifest.name, ["switch", "443", access, "--yes"], cli)).toBe(0);
        await core.reload(manifest.name);
        expect(core.rejected).toEqual([]);
        expect(await core.runPlugin(manifest.name, ["status", "--json"], cli)).toBe(0);
        const live = JSON.parse(output.at(-1)!);
        expect(live[0]).toMatchObject({ state: "active", access, liveAccess: access });
        expect(live[1]).toMatchObject({ state: "active", access: "serve", liveAccess: "serve" });
      };
      await change("funnel");
      expect(await sessions()).toContain("funnel --https=443 http://127.0.0.1:3000");
      await change("serve");
      await core.disable(manifest.name);
      const lines = await sessions();
      for (const port of [443, 5555]) {
        expect(lines.filter(l => l === "stop " + port)).toHaveLength(3);
      }
      expect(lines).toHaveLength(12);
    } finally { await core.stop(); }

    // An occupied port must abort the entire batch before starting any route.
    await writeFile(config, original.replace("5555", "8080"));
    const occupied = await startCore({ home, log() {} });
    try {
      await expect(occupied.enable(manifest.name)).rejects.toThrow("8080");
      expect(occupied.rejected[0]?.reason).toContain("8080");
      expect(await sessions()).toHaveLength(12);
    } finally { await occupied.stop(); }

    await writeFile(config, original.replace("5555", "5556"));
    const failed = await startCore({ home, log() {} });
    try {
      expect(failed.rejected[0]?.reason).toContain("denied access");
      expect((await sessions()).slice(-2)).toEqual(["serve --https=443 http://127.0.0.1:3000", "stop 443"]);
    } finally { await failed.stop(); }
  } finally { process.env.PATH = oldPath; }
}, 15000);

test("switch confirms public access, preserves the backend and never takes another saved port", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-ts-"));
  const config = await install(tmp.path);
  const initial = '[windline-tailscale]\nroutes = [{mode="tcp",localPort=8888,tailnetPort=9090},{mode="https",localPort=3000,tailnetPort=443}]\n';
  await writeFile(config, initial);
  const core = await startCore({ home: tmp.path, cliInvocation: true });
  try {
    const run = (...args: string[]) => core.runPlugin(manifest.name, args, cli);
    expect(await run("switch", "9090", "funnel", "--yes")).toBe(2);
    expect(await run("switch", "9090", "funnel", "443", "--yes")).toBe(2);
    expect(await run("switch", "9090", "funnel", "8443")).toBe(2);
    expect(await run("switch", "9090", "--yes")).toBe(2);
    expect(await run("setup", "funnel", "https", "4000", "9443", "--yes")).toBe(2);
    let confirm = false;
    const terminal = createPluginCliHost({ io, interactive: true, prompts: {
      ...cli.prompts,
      async select(message, choices) {
        if (message.includes("public port")) expect(choices.map(c => String(c.value))).toEqual(["8443", "10000"]);
        return choices[0].value;
      },
      async confirm(question, initial) {
        expect(initial).toBe(false);
        expect(question).toContain("public internet");
        expect(question).toContain("127.0.0.1:8888");
        expect(question).toContain("8443");
        return confirm;
      },
    } });
    expect(await core.runPlugin(manifest.name, ["switch"], terminal)).toBe(0);
    expect(await readFile(config, "utf8")).toBe(initial);
    confirm = true;
    expect(await core.runPlugin(manifest.name, ["switch"], terminal)).toBe(0);
    const saved = async () => (Bun.TOML.parse(await readFile(config, "utf8")) as Record<string, { routes: unknown }>)[manifest.name].routes;
    expect(await saved()).toEqual([{ mode: "tcp", access: "funnel", localPort: 8888, tailnetPort: 8443 }, https]);
    expect(await run("switch", "8443", "serve", "9090", "--yes")).toBe(0);
    expect(output.at(-1)).toContain("still be public");
    expect(await saved()).toEqual([{ mode: "tcp", access: "serve", localPort: 8888, tailnetPort: 9090 }, https]);
    expect(await run("setup", "funnel", "https", "4000", "10000", "--yes")).toBe(0);
    expect(await saved()).toContainEqual({ mode: "https", access: "funnel", localPort: 4000, tailnetPort: 10000 });
  } finally { await core.stop(); }
});
