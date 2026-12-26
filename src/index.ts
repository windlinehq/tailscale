import type { PluginDefinition } from "@windline/sdk";
import { run } from "./cli";
import { routes } from "./routes";
import { serve } from "./serve";

let stop: (() => Promise<void>) | undefined;

export default {
  config: { validate(values) { routes(values); } },
  async init(context) {
    if (context.cliInvocation) return;
    stop = await serve(routes(context.config.get()), context.log);
  },
  async unload() {
    const close = stop;
    stop = undefined;
    await close?.();
  },
  run,
} satisfies PluginDefinition;
