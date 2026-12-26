import type { CliDocSpec, CliPrompts, PluginRunInvocation } from "@windline/sdk";
import { funnelPortError, funnelPorts, port, routes, target, type Access, type Route } from "./routes";
import { status } from "./serve";

const yes = { flag: "--yes", hint: "Save without prompting, including public exposure for Funnel" };
const doc: CliDocSpec = {
  title: "Windline Tailscale",
  command: "windline plugin tailscale",
  sections: [{ title: "Routes", commands: [
    { name: "setup", hint: "Share a local service privately or publicly", args: "[serve|funnel] <https|tcp> <local-port> <port>", flags: [yes],
      examples: ["windline plugin tailscale setup serve https 3000 9443 --yes"],
      tip: "Serve is private by default. Funnel makes the service public on the internet." },
    { name: "switch", hint: "Change access between Serve and Funnel", args: "<port> <serve|funnel> [new-port]", flags: [yes],
      examples: ["windline plugin tailscale switch 9443 funnel 8443", "windline plugin tailscale switch 8443 serve"],
      tip: "Funnel is public. Reload the plugin to apply changes." },
    { name: "status", hint: "Compare saved routes with live access", flags: [{ flag: "--json", hint: "Print JSON" }] },
    { name: "remove", hint: "Remove a saved route", args: "[<port>]", flags: [{ ...yes, hint: "Save without prompting" }] },
  ] }],
};

const validate = (value: string) => port(value) ? undefined : "Enter a port from 1 to 65535.";
const accessName = (access: Access | null) => access === "funnel" ? "Funnel (public)" : access === "serve" ? "Serve (private)" : "None";

async function choosePublicPort(prompts: CliPrompts, saved: Route[]) {
  const choices = funnelPorts.filter(p => !saved.some(r => r.tailnetPort === p));
  if (!choices.length) throw new Error("All three Funnel ports have saved routes. Remove one first.");
  return prompts.select("Which public port should Funnel use?", choices.map(p => ({ value: String(p) })));
}

function confirmation(route: Route, old?: Route) {
  const change = old ? `Replace ${accessName(old.access ?? "serve")} on port ${old.tailnetPort} for ${target(old)}. ` : "";
  const mapping = `${target(route)} on ${route.mode.toUpperCase()} port ${route.tailnetPort}`;
  return change + (route.access === "funnel"
    ? `Expose ${mapping} to anyone on the public internet via Funnel?`
    : `Share ${mapping} only with your tailnet via Serve?`);
}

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
      else io.out(cli.table(["Address", "Local service", "Saved", "Live", "State"], rows.map(r =>
        [r.address, r.target, accessName(r.access), accessName(r.liveAccess), r.state])));
      return 0;
    }

    if (command !== "setup" && command !== "switch" && command !== "remove")
      return cli.printUsageError("Choose setup, switch, status or remove.", doc);
    const usage = (message: string) => cli.printUsageError(message, doc, [command]);
    const confirmed = params.at(-1) === "--yes";
    if (confirmed) params.pop();
    const ask = cli.interactive && !confirmed;
    if (!cli.interactive && !confirmed)
      return usage("Pass the route arguments and --yes to save without a terminal.");

    const current = await context.config.describe(token, context.name);
    const saved = routes(current.values);
    let old: Route | undefined;
    let route: Route | undefined;
    if (command === "setup") {
      if (ask && !params.length) {
        const access = await prompts.select("Who should be able to reach this service?", [
          { value: "serve", label: "Serve", hint: "Private to your tailnet" },
          { value: "funnel", label: "Funnel", hint: "Public internet" },
        ] as const);
        params.push(access, await prompts.select("What do you want to share?", [
          { value: "https", label: "HTTP app", hint: "Tailscale provides HTTPS" },
          { value: "tcp", label: "TCP service", hint: access === "funnel" ? "Your service must handle TLS" : "Forward the original protocol" },
        ]));
        params.push(await prompts.text("Which port does the service use on 127.0.0.1?", { validate }));
        params.push(access === "funnel" ? await choosePublicPort(prompts, saved)
          : await prompts.text("Which port should devices on your tailnet use?", { validate }));
      }
      const access = params[0] === "funnel" ? "funnel" : "serve";
      if (params[0] === access) params.shift();
      const [mode, local, remote] = params;
      const localPort = port(local), tailnetPort = port(remote);
      if (params.length !== 3 || (mode !== "https" && mode !== "tcp") || !localPort || !tailnetPort)
        return usage("Choose https or tcp and supply both ports (1 to 65535).");
      route = { mode, localPort, tailnetPort, access };
      old = saved.find(r => r.tailnetPort === tailnetPort);
    } else {
      if (ask && !params.length && saved.length) {
        params.push(await prompts.select("Which route do you want to " + command + "?", saved.map(r => ({
          value: String(r.tailnetPort), label: accessName(r.access ?? "serve") + " " + r.tailnetPort, hint: target(r),
        }))));
      }
      old = saved.find(r => r.tailnetPort === port(params[0]));
      if (!old) return usage("Choose a saved port. Try windline plugin tailscale status");
      if (command === "remove") {
        if (params.length !== 1) return usage("Choose a single saved port.");
      } else {
        const opposite = old.access === "funnel" ? "serve" : "funnel";
        const access = params[1] ?? (ask ? opposite : undefined);
        if ((access !== "serve" && access !== "funnel") || params.length > 3)
          return usage("Choose serve or funnel and optionally a new port.");
        if (access === "funnel" && !funnelPorts.includes(old.tailnetPort) && ask && params[2] === undefined)
          params[2] = await choosePublicPort(prompts, saved);
        const tailnetPort = params[2] === undefined ? old.tailnetPort : port(params[2]);
        if (!tailnetPort) return usage("Enter a port from 1 to 65535.");
        if (saved.some(r => r !== old && r.tailnetPort === tailnetPort))
          return usage("Another route already uses that port.");
        route = { ...old, access, tailnetPort };
      }
    }
    if (route?.access === "funnel" && !funnelPorts.includes(route.tailnetPort)) return usage(funnelPortError);
    if (route && old && (old.access ?? "serve") === route.access && old.mode === route.mode &&
        old.localPort === route.localPort && old.tailnetPort === route.tailnetPort) {
      io.out("Route already saved. Check windline plugin tailscale status");
      return 0;
    }
    let next: Route[];
    let question: string;
    if (route) {
      question = confirmation(route, old);
      next = old ? saved.map(r => r === old ? route : r) : [...saved, route];
    } else {
      if (!old) return usage("Choose a saved port.");
      question = `Stop sharing ${target(old)} on port ${old.tailnetPort} after reload?`;
      next = saved.filter(r => r !== old);
    }
    if (ask && !await prompts.confirm(question, false)) return 0;
    await context.config.patch(token, context.name, current.revision, { routes: next });
    io.out("Saved. Run windline plugin reload tailscale to apply changes, or start the runtime.");
    if (old?.access === "funnel") io.out("The old route may still be public until reload. Check tailscale funnel status.");
    return 0;
  } catch (error) {
    return cli.printError(error);
  }
}
