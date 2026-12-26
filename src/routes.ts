import type { ConfigRecord } from "@windline/sdk";

export type Access = "serve" | "funnel";
export type Route = { access?: Access; mode: "https" | "tcp"; localPort: number; tailnetPort: number };
export const funnelPorts = [443, 8443, 10000];
export const funnelPortError = "Funnel requires port 443, 8443 or 10000.";

export function port(input: string) {
  return /^[1-9][0-9]{0,4}$/.test(input) && Number(input) <= 65535 ? Number(input) : undefined;
}

// Core checks each route against the manifest before calling validate or init.
export function routes(values: ConfigRecord): Route[] {
  const result = (values.routes ?? []) as Route[];
  const seen = new Set<number>();
  for (const route of result) {
    if (route.access === "funnel" && !funnelPorts.includes(route.tailnetPort)) throw new Error(funnelPortError);
    if (seen.has(route.tailnetPort)) throw new Error(`Port ${route.tailnetPort} appears twice. Choose a distinct port for each route.`);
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
