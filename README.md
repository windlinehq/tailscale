# Windline Tailscale

Share local services privately with [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) or publicly with [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel). Each route forwards one listening port to one port on `127.0.0.1`. You choose both ports. A fresh installation opens nothing.

## Setup

Install Tailscale on the Windline host. For private Serve routes, install it on the connecting device too. Sign in and check `tailscale status`. The account running Windline needs the `tailscale` CLI on its PATH and permission to run Serve. HTTPS mode also requires HTTPS certificates on your tailnet.

Run these commands from the parent directory of the plugin checkout.

```sh
windline plugin install --local ./tailscale --copy
windline plugin tailscale setup
windline plugin reload tailscale
windline plugin tailscale status
```

If the runtime is stopped, start it instead of reloading. Setup asks who can connect, which protocol to use and which ports to forward, then shows the mapping before saving. Run it again to add a route or replace the one on a chosen listening port. The plugin uses Windline's config permissions and revision checks. If you bound the plugin to a service account, that account needs `config.plugins.windline-tailscale.read` and `config.plugins.windline-tailscale.write` for setup.

- **HTTPS** provides an HTTPS address for an HTTP app that supports a reverse proxy.
- **TCP** passes bytes through unchanged. Use it for services that handle their own TLS or check browser origins.

Check who can reach the chosen port under your tailnet policy. Keep the service's own authentication enabled. Any service that later occupies the same local port will also be reachable through the route.

## Switch an existing route

Run `windline plugin tailscale switch` to pick a saved route and switch its access. The confirmation defaults to no. The local port and protocol stay the same. Existing configurations without `access` use private Serve.

**Funnel makes the service accessible to anyone on the internet.** Enable MagicDNS, HTTPS and the Funnel permission for the device first. Use a service with its own authentication that is designed for public traffic. Funnel supports TLS on ports 443, 8443 and 10000. In TCP mode the local service must handle TLS for the device hostname.

For example, to switch an existing route on port 8443 to public access, run these commands.

```sh
windline plugin tailscale switch 8443 funnel
windline plugin reload tailscale
windline plugin tailscale status
```

To make it private again, run both commands below. **The public route stays live until reload.** Check `tailscale funnel status` afterward.

```sh
windline plugin tailscale switch 8443 serve
windline plugin reload tailscale
```

If the current port is unsupported, choose a free Funnel port when prompted or supply the new port as the last argument, for example `windline plugin tailscale switch 9443 funnel 8443`. The switch refuses to replace another saved route. The new port identifies the route from then on.

## Commands

For scripts, supply every argument and confirm changes with `--yes`. This skips the public exposure warning too. Setup accepts `serve` (the default) or `funnel` before `https` or `tcp`. This example maps an HTTP app on local port 3000 to HTTPS port 9443 and forwards TCP port 9000 to a local service on 8000.

```sh
windline plugin tailscale setup https 3000 9443 --yes
windline plugin tailscale setup tcp 8000 9000 --yes
windline plugin reload tailscale
windline plugin tailscale status --json
```

Status compares saved access (`access`) with the daemon’s current access on that port (`liveAccess`). `active` means a matching foreground mapping exists. It does not check the backend's health or whether another device can reach it. `inactive` means no listener was found. `occupied` means the port is in use with a different mapping or access setting. Status only lists saved routes, so removed routes disappear from this list before reload.

To remove the second route, specify its listening port.

```sh
windline plugin tailscale remove 9000 --yes
windline plugin reload tailscale
```

Changes take effect on reload or runtime startup. Until then, old routes remain active. To stop all of this plugin's routes immediately, use `windline plugin disable tailscale`. Use `windline plugin enable tailscale` to resume them.

## Configuration

You can also edit `config.toml` directly. Up to 16 routes are supported. The `tailnetPort` field names the listening port for both Serve and Funnel and must be unique across routes.

```toml
[windline-tailscale]
routes = [{ access = "serve", mode = "https", localPort = 3000, tailnetPort = 9443 }]
```

### Example with a browser app that validates its origin

Windline UI checks the request hostname, scheme and port. Keep this example private with Serve. Choose TCP mode with the **same port on both sides** and allow your machine's full MagicDNS name in the app. For example, if you chose port 8765 and your device is named `desktop.example.ts.net`, merge these settings into your existing tables:

```toml
[windline-ui]
host = "127.0.0.1"
hostnames = ["desktop.example.ts.net"]
port = 8765

[windline-tailscale]
routes = [{ mode = "tcp", localPort = 8765, tailnetPort = 8765 }]
```

Reload both affected plugins. For a local HTTP listener, open `http://desktop.example.ts.net:8765` on your other device. If the listener provides its own TLS certificate for that name, use HTTPS. The Tailscale plugin never reads or edits another plugin's settings.

## Lifecycle and troubleshooting

The runtime starts a foreground Serve or Funnel process per route. Only a route explicitly configured with `access = "funnel"` starts Funnel. The plugin never resets Serve, signs in or changes tailnet policy. Windline CLI invocations do not start listeners. On reload, disable or graceful shutdown, the plugin stops its own processes. If any route fails during startup, the plugin closes all routes it started in that attempt.

If a forwarding process exits unexpectedly, check `tailscale status` and `tailscale serve status` as the runtime account, then reload the plugin. After a forced runtime kill, check for leftover foreground processes before retrying. A conflicting listener blocks startup even if it forwards to the same service.

## Development

Use Bun 1.4 or newer with a sibling `../core` checkout for integration tests. Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`. The runtime has no npm dependencies. Tests use temporary Windline homes and a substitute Tailscale CLI. The process lifecycle test uses a POSIX executable and skips Windows.
