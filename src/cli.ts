import type { CliDocSpec, PluginRunInvocation } from "@windline/sdk";
import { port, routes, target, type Route } from "./routes";
import { status } from "./serve";

const yes = { flag: "--yes", hint: "Save without a confirmation prompt" };
const doc: CliDocSpec = {
  title: "Windline Tailscale",
  command: "windline plugin tailscale",
  sections: [{ title: "Private routes", commands: [
    { name: "setup", hint: "Share a local service with your tailnet", args: "[https|tcp <local-port> <tailnet-port>]", flags: [yes],
      examples: ["windline plugin tailscale setup https 3000 9443 --yes"],
      tip: "Use HTTPS for a local HTTP app or TCP for a raw connection. Reload the plugin to apply changes." },
    { name: "status", hint: "Compare saved routes with Tailscale Serve", flags: [{ flag: "--json", hint: "Print JSON" }] },
    { name: "remove", hint: "Remove a saved route", args: "[<tailnet-port>]", flags: [yes] },
  ] }],
};

const invalidPort = "Enter a port from 1 to 65535.";
const validate = (value: string) => port(value) ? undefined : invalidPort;

export async function run({ args: input, cli, context, token, userId }: PluginRunInvocation) {
  if (!cli) throw new Error("Update Windline Core to use the Tailscale CLI.");
  const { prompts, io } = cli;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }
    if (userId !== "root") throw new Error("Run this command from the local Windline CLI.");
    const args = input.length || !cli.interactive ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    const [command, ...params] = args;
    if (command === "status") {
      if (params.length && (params.length !== 1 || params[0] !== "--json"))
        return cli.printUsageError("Unexpected status argument.", doc, ["status"]);
      const saved = routes(context.config.get());
      const rows = saved.length ? await status(saved) : [];
      if (params.length) io.out(JSON.stringify(rows));
      else if (!rows.length) io.out("No saved routes. Try windline plugin tailscale setup");
      else io.out(cli.table(["Tailnet", "Local service", "State"], rows.map(r => [r.address, r.target, r.state])));
      return 0;
    }

    if (command !== "setup" && command !== "remove")
      return cli.printUsageError("Choose setup, status or remove.", doc);
    const confirmed = params.at(-1) === "--yes";
    if (confirmed) params.pop();
    const ask = cli.interactive && !confirmed;
    if (!cli.interactive && !confirmed)
      return cli.printUsageError("Pass the route arguments and --yes to save without a terminal.", doc, [command]);

    const current = await context.config.describe(token, context.name);
    const saved = routes(current.values);
    let next: Route[];
    let question: string;
    if (command === "setup") {
      if (ask && !params.length) {
        params.push(await prompts.select("What do you want to share?", [
          { value: "https", label: "HTTP app", hint: "Tailscale provides HTTPS" },
          { value: "tcp", label: "TCP service", hint: "Keep the original protocol for TLS or strict origin checks" },
        ]));
        params.push(await prompts.text("Which port does the service use on 127.0.0.1?", { validate }));
        params.push(await prompts.text("Which port should devices on your tailnet use?", { validate }));
      }
      const [mode, local, remote] = params;
      const localPort = port(local), tailnetPort = port(remote);
      if (params.length !== 3 || (mode !== "https" && mode !== "tcp") || !localPort || !tailnetPort)
        return cli.printUsageError("Choose https or tcp and supply both ports (1 to 65535).", doc, [command]);
      const route = { mode, localPort, tailnetPort } satisfies Route;
      const old = saved.find(r => r.tailnetPort === tailnetPort);
      if (old && old.mode === mode && old.localPort === localPort) {
        io.out("Route already saved. Check windline plugin tailscale status");
        return 0;
      }
      next = old ? saved.map(r => r === old ? route : r) : [...saved, route];
      question = `${old ? "Replace " + target(old) + " with" : "Share"} ${target(route)} on tailnet ${mode.toUpperCase()} port ${tailnetPort}?`;
    } else {
      if (ask && !params.length && saved.length) {
        params.push(await prompts.select("Which route should be removed?", saved.map(r => ({
          value: String(r.tailnetPort), label: r.mode.toUpperCase() + " " + r.tailnetPort, hint: target(r),
        }))));
      }
      const old = saved.find(r => r.tailnetPort === port(params[0]));
      if (!old || params.length !== 1) return cli.printUsageError("Choose a saved tailnet port.", doc, [command]);
      next = saved.filter(r => r !== old);
      question = `Stop sharing ${target(old)} on tailnet port ${old.tailnetPort} after reload?`;
    }
    if (ask && !await prompts.confirm(question, false)) return 0;
    await context.config.patch(token, context.name, current.revision, { routes: next });
    io.out("Saved. Run windline plugin reload tailscale to apply changes, or start the runtime.");
    return 0;
  } catch (error) {
    return cli.printError(error);
  }
}
