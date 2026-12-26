import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { address, target, type Route } from "./routes";

const exec = promisify(execFile);
const reload = "Run windline plugin reload tailscale after fixing the problem.";

function executable() {
  const binary = Bun.which("tailscale", { PATH: process.env.PATH });
  if (!binary) throw new Error("Install Tailscale and put tailscale on the Windline service PATH.");
  return binary;
}

function failure(message: string) {
  if (/access denied|permission denied|sudo|operator/i.test(message))
    return new Error("Tailscale denied access. Check Serve permissions for the Windline service account.");
  if (/https|certificate|enable serve/i.test(message))
    return new Error("Check that HTTPS certificates and Serve are enabled for this tailnet.");
  return new Error("Tailscale Serve failed. Check tailscale status and tailscale serve status as the Windline service account.");
}

async function readJson(args: string[]) {
  const binary = executable();
  let output: string;
  try {
    output = (await exec(binary, [...args, "--json"], {
      timeout: 5000, killSignal: "SIGKILL", windowsHide: true,
    })).stdout;
  } catch (error) {
    throw failure((error as { stderr?: string }).stderr ?? "");
  }
  try {
    const value = JSON.parse(output);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw new Error("Unexpected Tailscale JSON. Check your Tailscale CLI version.");
}

type ServeConfig = {
  TCP?: Record<string, { HTTPS?: boolean; TCPForward?: string }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, ServeConfig>;
};

export function state(config: ServeConfig, route: Route, host: string) {
  const port = route.tailnetPort;
  const key = host + ":" + port;
  const foreground = Object.values(config.Foreground ?? {});
  const listeners = [config, ...foreground];
  const onPort = (name: string) => name.endsWith(":" + port);
  if (listeners.some(c => Object.entries(c.AllowFunnel ?? {}).some(([k, v]) => onPort(k) && v)))
    return "funnel";
  const used = listeners.filter(c => c.TCP?.[port] || Object.keys(c.Web ?? {}).some(onPort));
  if (!used.length) return "inactive";
  // A background mapping belongs to someone else even if the target is identical.
  if (used.length === 1 && used[0] !== config) {
    const tcp = used[0].TCP?.[port];
    if (route.mode === "https"
      ? tcp?.HTTPS && used[0].Web?.[key]?.Handlers?.["/"]?.Proxy === target(route)
      : tcp?.TCPForward === "127.0.0.1:" + route.localPort) return "active";
  }
  return "occupied";
}

export async function status(routes: Route[]) {
  const node = await readJson(["status", "--peers=false"]);
  if (node.BackendState !== "Running")
    throw new Error("Tailscale is offline. Check tailscale status and sign in on this machine.");
  const name = node.Self?.DNSName;
  if (typeof name !== "string" || !/^[a-z0-9.-]+$/i.test(name))
    throw new Error("Tailscale did not return a device DNS name. Check MagicDNS.");
  const host = name.replace(/\.$/, "");
  const config: ServeConfig = await readJson(["serve", "status"]);
  return routes.map(route => ({
    ...route, address: address(route, host), target: target(route), state: state(config, route, host),
  }));
}

type Stop = () => Promise<void>;

async function start(route: Route, children: Set<ChildProcess>, log: (message: string) => void): Promise<Stop> {
  const port = route.tailnetPort;
  // No --bg. The foreground CLI owns a daemon watch session. Closing it
  // removes that session alone, even when other Serve routes exist.
  const child = spawn(executable(), ["serve", "--" + route.mode + "=" + port, target(route)], {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let stderr = "";
  let ready = false;
  let stopping = false;
  children.add(child);
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2048); });
  const closed = new Promise<void>(resolve => {
    child.on("error", () => { stderr = "Could not run Tailscale."; });
    child.once("close", () => {
      children.delete(child);
      resolve();
      if (ready && !stopping) {
        // Core may already have deactivated the logger during shutdown.
        try { log(`Tailscale Serve stopped on port ${port}. ${reload}`); } catch {}
      }
    });
  });
  async function stop() {
    stopping = true;
    if (!children.has(child)) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
    try { await closed; } finally { clearTimeout(timer); }
  }

  // Serve writes its foreground banner after tailscaled accepts the route.
  // Confirm the actual mapping through JSON before reporting success.
  const output = new Promise<void>(resolve => child.stdout.once("data", () => resolve()));
  child.stdout.resume();
  const timeout = new AbortController();
  try {
    await Promise.race([
      output,
      closed.then(() => { throw failure(stderr); }),
      delay(8000, null, { signal: timeout.signal }).then(() => {
        throw new Error("Serve timed out. Check Tailscale permissions and HTTPS settings.");
      }),
    ]);
    const [check] = await status([route]);
    if (check.state !== "active" || child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Could not verify private Tailscale Serve on port ${port}. Check tailscale serve status.`);
    ready = true;
    log(`Serving ${check.target} at ${check.address} on the tailnet.`);
    return stop;
  } catch (error) {
    await stop();
    throw error;
  } finally {
    timeout.abort();
  }
}

export async function serve(routes: Route[], log: (message: string) => void): Promise<Stop> {
  if (!routes.length) return async () => {};
  const conflict = (await status(routes)).find(r => r.state !== "inactive");
  if (conflict)
    throw new Error(`Tailnet port ${conflict.tailnetPort} is already in use. Check tailscale serve status or choose another port.`);
  const children = new Set<ChildProcess>();
  const stops: Stop[] = [];
  const terminate = () => { for (const child of children) child.kill("SIGTERM"); };
  process.once("exit", terminate);
  const stop = async () => {
    process.off("exit", terminate);
    await Promise.all(stops.splice(0).map(fn => fn()));
  };
  try {
    // The CLI updates one shared daemon config. Serialize writes to avoid stale revisions.
    for (const route of routes) stops.push(await start(route, children, log));
    if (children.size !== routes.length) throw new Error("A Tailscale Serve process exited during startup.");
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
