import { appendFileSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const directory = import.meta.dir;
const trace = line => appendFileSync(join(directory, "trace"), line + "\n");
const name = "host.example.ts.net";
if (args.join(" ") === "status --peers=false --json") {
  console.log(JSON.stringify({ BackendState: "Running", Self: { DNSName: name + "." } }));
} else if (args.join(" ") === "serve status --json") {
  const Foreground = {};
  for (const key of readdirSync(directory).filter(k => k.startsWith("session-"))) {
    Foreground[key] = JSON.parse(readFileSync(join(directory, key), "utf8"));
  }
  console.log(JSON.stringify({ TCP: { 8080: { HTTP: true } }, Foreground }));
} else {
  const [, mode, port] = /^--(https|tcp)=(\d+)$/.exec(args[1]) ?? [];
  if (args[0] !== "serve" || !mode || args.length !== 3) throw new Error("Unexpected command");
  if (port === "5556") {
    console.error("access denied");
    process.exit(1);
  }
  const path = join(directory, "session-" + port);
  const config = mode === "https"
    ? { TCP: { [port]: { HTTPS: true } }, Web: { [name + ":" + port]: { Handlers: { "/": { Proxy: args[2] } } } } }
    : { TCP: { [port]: { TCPForward: args[2].replace(/^tcp:\/\//, "") } } };
  writeFileSync(path, JSON.stringify(config), { flag: "wx" });
  trace(args.join(" "));
  process.on("SIGTERM", () => {
    unlinkSync(path);
    trace("stop " + port);
    process.exit(0);
  });
  console.log("Available within your tailnet:");
  setInterval(() => {}, 60000);
}
