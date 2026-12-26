import type { ConfigRecord } from "@windline/sdk";

export type Route = { mode: "https" | "tcp"; localPort: number; tailnetPort: number };

export function port(input: string) {
  return /^[1-9][0-9]{0,4}$/.test(input) && Number(input) <= 65535 ? Number(input) : undefined;
}

// Core checks each route against the manifest before calling validate or init.
export function routes(values: ConfigRecord): Route[] {
  const result = (values.routes ?? []) as Route[];
  const seen = new Set<number>();
  for (const route of result) {
    if (seen.has(route.tailnetPort)) throw new Error(`Tailnet port ${route.tailnetPort} appears twice. Choose a distinct port for each route.`);
    seen.add(route.tailnetPort);
  }
  return result;
}

export function target(route: Route) {
  return `${route.mode === "https" ? "http" : "tcp"}://127.0.0.1:${route.localPort}`;
}

export function address(route: Route, host: string) {
  const suffix = route.mode === "https" && route.tailnetPort === 443 ? "" : ":" + route.tailnetPort;
  return `${route.mode}://${host}${suffix}`;
}
