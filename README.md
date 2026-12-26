# Windline Tailscale

Share local services with devices on your tailnet using [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve). Each route forwards one tailnet port to one port on `127.0.0.1`. You choose both ports. A fresh installation opens nothing.

## Setup

Install Tailscale on the Windline host and on the connecting device. Sign in and check `tailscale status`. The account running Windline needs the `tailscale` CLI on its PATH and permission to run Serve. HTTPS mode also requires HTTPS certificates on your tailnet.

From the parent directory of the plugin checkout, run:

```sh
windline plugin install --local ./tailscale --copy
windline plugin tailscale setup
windline plugin reload tailscale
windline plugin tailscale status
```

If the runtime is stopped, start it instead of reloading. Setup asks for the mode, local port and tailnet port, then shows the mapping before saving. Run it again to add a route or replace the one on a chosen tailnet port. The plugin uses Windline's config permissions and revision checks. If you bound the plugin to a service account, that account needs `config.plugins.windline-tailscale.read` and `config.plugins.windline-tailscale.write` for setup.

- **HTTPS** provides an HTTPS address for an HTTP app that supports a reverse proxy.
- **TCP** passes bytes through unchanged. Use it for services that handle their own TLS or check browser origins.

Check who can reach the chosen port under your tailnet policy. Keep the service's own authentication enabled. Any service that later occupies the same local port will also be reachable through the route.

## Commands

For scripts, supply every argument and confirm changes with `--yes`. This example maps an HTTP app on local port 3000 to HTTPS port 9443 and forwards TCP port 9000 to a local service on 8000.

```sh
windline plugin tailscale setup https 3000 9443 --yes
windline plugin tailscale setup tcp 8000 9000 --yes
windline plugin reload tailscale
windline plugin tailscale status --json
```

Status compares the saved routes with the local daemon. `active` means a matching foreground mapping exists. It does not check the backend's health or whether another device can reach it. `inactive` means no listener was found. `occupied` or `funnel` means another mapping uses the port. Status only lists saved routes, so removed routes disappear from this list before reload.

To remove the second route, specify its **tailnet** port:

```sh
windline plugin tailscale remove 9000 --yes
windline plugin reload tailscale
```

Changes take effect on reload or runtime startup. Until then, old routes remain active. To stop all of this plugin's routes immediately, use `windline plugin disable tailscale`. Use `windline plugin enable tailscale` to resume them.

## Configuration

You can also edit `config.toml` directly. Up to 16 routes are supported. Each tailnet port must be unique.

```toml
[windline-tailscale]
routes = [{ mode = "https", localPort = 3000, tailnetPort = 9443 }]
```

### Example with a browser app that validates its origin

Windline UI checks the request hostname, scheme and port. Choose TCP mode with the **same port on both sides** and allow your machine's full MagicDNS name in the app. For example, if you chose port 8765 and your device is named `desktop.example.ts.net`, merge these settings into your existing tables:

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

The runtime starts a foreground Serve process per route. The plugin never enables Funnel, resets Serve, signs in or changes tailnet policy. Windline CLI invocations do not start listeners. On reload, disable or graceful shutdown, the plugin stops its own processes. If any route fails during startup, the plugin closes all routes it started in that attempt.

If a Serve process exits unexpectedly, check `tailscale status` and `tailscale serve status` as the runtime account, then reload the plugin. After a forced runtime kill, check for leftover foreground processes before retrying. A conflicting listener blocks startup even if it forwards to the same service.

## Development

Use Bun 1.4 or newer with a sibling `../core` checkout for integration tests. Run `bun install --frozen-lockfile`, `bun run typecheck` and `bun test`. The runtime has no npm dependencies. Tests use temporary Windline homes and a substitute Tailscale CLI. The process lifecycle test uses a POSIX executable and skips Windows.
