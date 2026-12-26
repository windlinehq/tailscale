import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { address, target, type Access, type Route } from "./routes";

const exec = promisify(execFile);
const reload = "Run windline plugin reload tailscale after fixing the problem.";

function executable() {
  const binary = Bun.which("tailscale", { PATH: process.env.PATH });
  if (!binary) throw new Error("Install Tailscale and put tailscale on the Windline service PATH.");
  return binary;
}

function failure(message: string, funnel = false) {
  if (funnel) return new Error("Tailscale Funnel failed. Check Funnel permission, HTTPS and MagicDNS for this device.");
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

export function inspect(config: ServeConfig, route: Route, host: string): {
  state: "inactive" | "occupied" | "active"; liveAccess: Access | null;
} {
  const port = route.tailnetPort;
  const key = host + ":" + port;
  const foreground = Object.values(config.Foreground ?? {});
  const listeners = [config, ...foreground];
  const onPort = (name: string) => name.endsWith(":" + port);
  const publicListeners = listeners.filter(c =>
    Object.entries(c.AllowFunnel ?? {}).some(([k, v]) => onPort(k) && v));
  const used = listeners.filter(c => c.TCP?.[port] || Object.keys(c.Web ?? {}).some(onPort));
  const liveAccess = publicListeners.length ? "funnel" : used.length ? "serve" : null;
  if (!liveAccess) return { state: "inactive", liveAccess };

  // Only accept public access on the exact foreground listener we verified.
  // Background entries and other hostnames on this port are conflicts.
  if (used.length === 1 && used[0] !== config) {
    const listener = used[0];
    const tcp = listener.TCP?.[port];
    const matchingTarget = route.mode === "https"
      ? tcp?.HTTPS && listener.Web?.[key]?.Handlers?.["/"]?.Proxy === target(route)
      : tcp?.TCPForward === "127.0.0.1:" + route.localPort;
    const matchingAccess = route.access === "funnel"
      ? publicListeners.length === 1 && listener.AllowFunnel?.[key] === true
      : !publicListeners.length;
    if (matchingTarget && matchingAccess) return { state: "active", liveAccess };
  }
  return { state: "occupied", liveAccess };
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
    ...route, access: route.access ?? "serve", address: address(route, host), target: target(route),
    ...inspect(config, route, host),
  }));
}

type Stop = () => Promise<void>;

async function start(route: Route, children: Set<ChildProcess>, log: (message: string) => void): Promise<Stop> {
  const port = route.tailnetPort;
  const access = route.access ?? "serve";
  const label = access === "funnel" ? "Funnel" : "Serve";
  // No --bg. The foreground CLI owns a daemon watch session. Closing it
  // removes that session alone, even when other Serve routes exist.
  const child = spawn(executable(), [access, "--" + route.mode + "=" + port, target(route)], {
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
        try { log(`Tailscale ${label} stopped on port ${port}. ${reload}`); } catch {}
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

  // Tailscale writes its foreground banner after tailscaled accepts the route.
  // Confirm the actual mapping through JSON before reporting success.
  const output = new Promise<void>(resolve => child.stdout.once("data", () => resolve()));
  child.stdout.resume();
  const timeout = new AbortController();
  try {
    await Promise.race([
      output,
      closed.then(() => { throw failure(stderr, access === "funnel"); }),
      delay(8000, null, { signal: timeout.signal }).then(() => {
        throw new Error(`${label} timed out. Check Tailscale permissions and HTTPS settings.`);
      }),
    ]);
    const [check] = await status([route]);
    if (check.state !== "active" || child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Could not verify Tailscale ${label} on port ${port}. Check tailscale serve status.`);
    ready = true;
    log(`${label} (${access === "funnel" ? "public internet" : "tailnet only"}) ${check.address} to ${check.target}`);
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
    throw new Error(`Port ${conflict.tailnetPort} is already in use. Check tailscale serve status or choose another port.`);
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
    if (children.size !== routes.length) throw new Error("A Tailscale process exited during startup.");
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
