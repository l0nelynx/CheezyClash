# CheezyClash Desktop

Desktop client for Mihomo (Clash.Meta), with Proxy mode and TUN through Windows, Linux and macOS system helpers.

### Exit proxy

Open **Proxies → Exit proxy**, paste an HTTP or SOCKS5 proxy URL, enable the exit
and check the profile groups that should use it. **Apply** saves the choice.
The catalog is shared across profiles. Each profile remembers its own exit and
group selection. **Check exit IP** sends an HTTPS request to api.ipify.org through
the applied chain. The Home IP widget follows the profile's ordinary rules.
In **Connections**, search for a site's hostname to see its matched rule and
route, for example **Work → VLESS DE → Residential UK**. The first hop comes
from the core's live connections. If several servers fit the same connection,
the client shows **Unknown first hop**.

In Mihomo rule mode, matching traffic travels from the selected Home server to
the exit proxy and then to the destination. HTTP carries TCP. Enable SOCKS5 UDP
when both hops support it. An unavailable exit or unsupported UDP fails closed
for matching traffic. Automatic groups share their native server choice when
their configuration guarantees a remote or rejecting route. If an automatic
group can resolve to DIRECT or a mutable provider's local fallback, the dialog
identifies that group and the chain blocks until a suitable first hop is chosen.

Run `npm run test:exit-proxy` for rule and selector cases. With the Desktop
sidecar available, `npm run test:exit-core` exercises both exit protocols,
TCP/UDP, the HTTPS IP check and failures on a local topology. Set `MIHOMO_BIN`
to test another copy of the bundled sidecar. `npm run test:exit-storage` checks
credentials and the working YAML in an isolated Electron session. The native
TUN test (`npm run test:exit-core -- --tun`) requires network administration
privileges and adds a route to the test address `198.51.100.9/32`. On macOS
the fixture also uses loopback aliases `127.0.0.2` and `127.0.0.3`.

📚 **Full documentation:** [CheezyClash docs](https://l0nelynx.github.io/CheezyClash-docs/)

**UX/UI concept:** Run `npm run preview:ux` for the isolated interactive desktop
mockup. See [design review and renders](design-preview/README.md) for scenarios,
proposals, and screenshot generation.

The production Home screen now uses compact connection, first-group VPN and
profile/subscription widgets within the existing 800×700 window (minimum
800×560). Dark mode has a black background. The power control, session clock and
Proxy/TUN selector share the graph-backed connection card. Mode changes use the
existing lifecycle coordinator and require confirmation while connected; a
provider-controlled mode remains read-only. The clock uses the successful core
start time and shows an unknown value after recovery of an already-running
helper instead of inventing a start time. Connection totals are the core's session
counters. Service availability probes are not implemented in this UI change.
Logs and About are available from Settings. All existing proxy layouts remain.

The logo-only sidebar can collapse to icons and remembers that preference.
Its footer shows the installed version and quits through the normal disconnect
and helper cleanup lifecycle. The connection heading uses `profile-title`, with
the local profile name as fallback; core status is green when running and red
on error. Subscription Support uses the provider's existing `support-url`.
Provider announcements occupy a dismissible card below the connection widget;
long messages scroll inside that card.

The Connection widget shows the public IP and country flag reported by an
external provider. Lookups use an isolated Electron session through the applied
Mihomo HTTP/SOCKS listener (or active TUN if there is no listener), following the
profile's routing rules. The process-wide cooldown is **60 seconds between
attempts**, including failures and provider fallback. Reconnects, server changes
and renderer reloads cannot reset it. Old IP/flag values disappear immediately;
aborted or late responses cannot restore them. `Retry-After` and ip-api's
`X-Rl`/`X-Ttl` can extend the wait. Successful results stay cached until the route
changes; opening Home resumes pending work. A missing country leaves a globe
instead of an invented flag. No IP or geolocation history is persisted.

Providers are tried in order after a failure, with the same cooldown:
[IPQuery](https://ipquery.io/developers/api),
[IPinfo](https://support.ipinfo.io/hc/en-us/articles/30792479436562-What-Is-the-Difference-Between-Using-the-Authenticated-Free-Plan-and-the-Public-API-With-No-Account),
[SeeIP](https://seeip.org/), [ident.me](https://api.ident.me/), and
[ip-api](https://ip-api.com/docs/api:json) (its free endpoint uses HTTP).
`npm run test:public-ip` checks routing, response normalization, cooldown storms,
stale replies and rate-limit backoff using isolated fixtures, without live API
calls or changing the system proxy.

After `npm run build`, `npm run test:widgets` checks the real renderer with
isolated IPC fixtures, including 800×700 fit, 800×560 popover placement,
search/selection, Escape focus return, mode-change cancellation, sidebar
persistence, subscription actions, announcements and core status colors. It writes
screenshots to `design-preview/screenshots/11-client-home-800.png` and related
files. It never starts a core or changes the system proxy.

## Stack

- Electron + Vite + React + TypeScript + Tailwind
- **mihomo** sidecar built from the same `core/src/main/golang` go.mod as Android `libclash` (published on `libclash-<hash>` releases — not stock MetaCubeX Alpha)
- Go **Helper Service** on Windows, Linux and macOS

## Quick start

To inspect the current renderer against an already-running installed client,
build and launch the separate live UI host (English by default):

```powershell
npm run build
npm run preview:live -- --source "$env:APPDATA/CheezyVPN" --language en
```

Use `--language ru` or Settings → Language for Russian. The source directory is
read only; UI preferences live in a separate temporary directory. This host reads
the existing controller's profiles, groups, traffic and connections, and resolves
public IP through its applied proxy configuration. It never launches, restarts or
stops the core, changes system proxy settings, or writes the installed client's
store. Connection/profile mutations remain in the installed client. Closing or
quitting this window only exits the live UI. A recovered connection's start time
and the installed client's log history are unavailable in this host.
Pass `--capture` to save a local screenshot in the temporary UI directory.
Generated mock/fixture screenshots are ignored by Git and can be regenerated.

```bash
cd desktop
npm install
npm run fetch-core   # download sidecar for this OS (same go hash as Android)
# or: npm run build-core  # local go build when the release asset is missing
npm run build:helper # Host-platform helper (Windows/Linux/macOS TUN)
npm run dev
```

## Release (Windows)

Build a ready installer + portable zip:

```bash
cd desktop
npm install
npm run fetch-core
npm run build:helper
npm run dist:win
```

Artifacts land in `desktop/release/`:

- `CheezyClash-win-x64.exe` — NSIS installer (registers helper service)
- `CheezyClash-win-x64.zip` — portable

Filenames omit the version so GitHub `…/releases/latest/download/CheezyClash-win-x64.exe` links stay stable.

On Windows, packaging skips code signing (`signAndEditExecutable: false`) so electron-builder does not need Developer Mode for winCodeSign symlinks. Set `CSC_IDENTITY_AUTO_DISCOVERY=false` if a local cache still tries to extract signing tools.

When a registered installation is found, the RU/EN NSIS wizard defaults to
**Update in place**. This keeps its installation scope, directory, AppUserModelID
and existing Desktop/Start Menu shortcuts (including intentionally deleted
shortcuts). It does not run the old uninstaller, unregister the app or remove
Windows pins. A silent installation also updates the existing location; `/D`
does not relocate an update. Select **Change installation location or users**
for a reinstall instead; moving an installation can reset shortcuts/pins.

Before replacing files, the installer stops the helper service owned by that
directory, then terminates the installed app/core and waits for exit. It uses
exact executable paths, not process names; another installed/portable copy or
another product's helper is left alone. If stopping fails (for example, service
control requires administrator rights), installation aborts before replacement;
rerun the installer as administrator. Updating reuses the helper service rather
than deleting/recreating it. First TUN connect still syncs the core SHA256
allowlist via the app (same as `Ensure helper` on Home).

`npm run test:installer` checks the upstream NSIS extension contract and, on
Windows, mocked process/service isolation. `npm run test:installer -- --compile`
compiles tiny CheezyClash/CheezyVPN installer fixtures on Windows, including the
uninstaller; it never installs them or launches the app. The fixtures omit the
updater's separate `elevate.exe` payload (not used by the installer UAC flow).
Before release, check an actual old-version → new-version upgrade in a disposable
Windows environment: pin the app, hash the `.lnk` files, start a tunnel, update,
verify unchanged links/pins and the new version, then verify normal uninstall.

Linux / macOS: `npm run dist:linux` / `npm run dist:mac`. Linux publishes both
AppImage and `.deb`; install the `.deb` when you need reliable
`cheezyclash://` desktop integration. A standalone AppImage needs a desktop
integration tool before the browser can discover its custom-scheme handler.

## macOS installation and TUN

See [macOS installation guide (RU)](docs/macos-install.md) for installing the
unsigned/ad-hoc-signed app, Gatekeeper's **Open Anyway**, first TUN connection,
administrator approval, repair and removal. No Apple Developer Program is needed.
Move the app to `/Applications` before enabling TUN. On first connect the app
installs a per-user LaunchDaemon through macOS administrator authorization and
continues connecting. Later core/helper updates require authorization again.
Cancelling setup leaves the connection off; Proxy is an explicit alternative.

The helper uses a Unix socket with peer-UID validation, root-owned executables
and a fixed launch command. The privileged core's file access and executable
launches are restricted with Seatbelt; TUN caches live in protected service
storage. Custom files must be inside app data and use absolute read paths;
downloads use relative paths under the service runtime. Native DNS registration
is enabled when omitted by the profile. Normal exit stops TUN; a lost client
lease also stops it, and sleep/wake reconnects an active tunnel.

`npm run test:mac-helper` uses mocked OS calls. Native service/TUN verification
is defined in Desktop CI on macOS; installer prompts and downloaded-DMG
Gatekeeper behavior still require a clean Mac acceptance test.

## Linux TUN helper

Linux TUN requires a systemd host, `/dev/net/tun`, and administrative authorization
through polkit (`pkexec`) for first installation or an executable update. Run the
desktop app as your normal user. Choose TUN or **Install helper** to install it.
Proxy mode does not require installation. `npm run dist:linux` builds and bundles
the helper automatically.

The installer copies the helper and core out of the AppImage into
`/usr/local/libexec/cheezyclash/<UID>/`, owned by root and not writable by the user.
It installs `cheezyclash-helper-<UID>.socket` and `.service` in
`/etc/systemd/system/`. The socket is enabled at boot; the helper is activated on
access, and starts the core only on a connection request. The service runs as the
desktop user's UID with only `CAP_NET_ADMIN`, `CAP_NET_RAW`, and
`CAP_NET_BIND_SERVICE`, not as root. Configurations and downloaded resources remain
owned by that user. Features requiring additional privileges (for example changing
the system time or inspecting other users' processes) are intentionally unavailable.

The Unix socket `/run/cheezyclash-helper-<UID>.sock` has mode `0600`; the server also
checks kernel peer credentials. It exposes only ping/start/stop. The installed core
path is fixed, arguments are constructed by the helper, and neither executable
replacement nor allowlist changes are available over the socket. Both executable
hashes are checked during setup; updates require another polkit authorization.
Linux never uses the legacy localhost HTTP helper or setuid inside an AppImage.
Stopping sends SIGTERM and waits for graceful core cleanup, then kills a stalled
process after eight seconds. Logs are written to the system journal. A normal app
exit stops the core; closing to the tray keeps the connection. The helper remains
available for later requests and does not start a tunnel automatically after reboot.

Fedora Atomic's writable `/etc` and `/usr/local` (backed by `/var/usrlocal`) are used
without remounting `/usr`. The installer restores SELinux file contexts when
`restorecon` is available; it never disables SELinux. A host that forbids local
system services, or uses a different init system, must use Proxy mode in this version.

For Distrobox, install the same app version's helper **on the host first** by opening
CheezyClash on the host and enabling TUN once. Installation inside a container is
rejected. A container client can reuse the host helper only if the socket is
accessible (through `/run/host/run` or `/run`), the UID is preserved, networking is
shared with the host, and profile/home paths refer to the same files on the host.
The start request checks the network namespace and host file accessibility.
Containers with private networks or private profile storage are not supported;
run the desktop app on the host instead. No automatic container privilege escalation
or container-to-host installation is performed.

Diagnostics and removal, run on the host as the desktop user:

```sh
journalctl -u "cheezyclash-helper-$(id -u).service" -b
pkexec "/usr/local/libexec/cheezyclash/$(id -u)/cheezy-helper" --uninstall "$(id -u)"
```

Removal stops the owned service/socket and removes only its unit files and installed
binaries, leaving user profiles intact. Removing the AppImage alone leaves the
independently installed helper in place.

Validation: `npm run test:linux-helper` exercises client authorization and container
boundaries with mocked OS calls. `cd helper && go test -race ./...` on Linux also
checks Unix peer credentials, child lifecycle and systemd unit syntax. Before a
release, smoke-test an actual AppImage install/connect/disconnect/update/uninstall
on a systemd host, Fedora Atomic with SELinux enforcing, and a Distrobox using shared
host networking and profiles. These tests require a real Linux environment and
are not replaced by cross-compilation from Windows.

## Deep links

- Open Desktop owns only `cheezyclash://add/<encoded HTTPS URL>`.
- Account-login deep links are intentionally rejected in the Open build.
- Development runs never register production schemes to `electron.exe`; pass a
  URL in argv when testing the parser locally.
- CheezyVPN uses its own `cheezyvpn://` scheme. Android keeps `cheezy://`.

## Zashboard and controller password

Desktop preserves `secret` from the active profile YAML; it never replaces it
with a generated global password. Missing, null or explicitly empty `secret`
means no controller authentication. The controller remains bound to loopback
(`127.0.0.1:9090`); use a non-empty secret if other local software is untrusted.

Without dashboard settings, Desktop supplies `external-ui: ui` and the Zashboard
FiraSans ZIP URL. Explicit UI paths/download URLs are preserved. The Zashboard
button opens the local panel with the applied controller's host, port and secret
in `#/setup?...`, using URL encoding. The fragment is not sent in the HTTP request
but can remain in browser history; do not share the complete setup URL.

Both direct and helper launches read credentials from the effective YAML.
Subscription updates that are not applied do not change the client's credentials.
Changing `secret` or the UI directory requires a coordinated core restart because
Mihomo's soft `PUT /configs` does not recreate the controller. Other live changes
still use a soft reload, serialized with start/stop/profile switching.

A last-applied controller snapshot allows a restarted UI to reconnect to a helper
even when the on-disk profile has since been refreshed. During upgrade, the old
generated `config.yaml` is used only to reconnect to an already-running core;
the next start/reload uses the source YAML password. The legacy global
`controllerSecret` setting is no longer read or written.

## Scripts

### Startup and automatic connection

On Windows, **Launch at system startup** uses a Task Scheduler logon task for the
current user, with no configured delay, password, elevation, idle/network
prerequisite, or battery restriction. It runs the installed executable with
`--hidden` at normal process priority. Windows still controls when CPU time is
available; this does not guarantee starting before every other application.
The task is scoped to the product, Windows user and executable path. On the first
launch after upgrading, an enabled legacy Run entry is migrated only after the
new task is registered and verified. A registration failure leaves the legacy
entry in place and is logged. Manage this startup preference inside the app;
scheduled tasks are separate from Windows' ordinary Startup Apps list.
Disabling startup removes the owned task, and uninstall removes owned tasks for
that executable across users. Another installation's entries are preserved.

A `--hidden` launch starts the tray and core without creating a BrowserWindow or
loading React. Opening from the tray, a manual second launch, macOS activation,
or a deep link creates the window on demand. Repeated `--hidden` launches keep
the running instance hidden. Proxy recovery still completes before connection
work starts, and tray status follows core events without renderer polling.

**Connect when the app starts** connects the saved active profile before account
subscription synchronization. Sync runs afterward without hot-reloading the
connected core; updated profile data applies on the next explicit reload or
connection. If there is no saved profile, startup obtains subscriptions first.
A manual lifecycle action during that wait prevents a late auto-connect.
Home shows **Configuration updated. Reconnect to apply.** below Disconnect when
the saved active YAML's byte size differs from the configuration passed to the
running core. Profile-change events refresh this hint immediately. The applied
UTF-8 byte size persists with the controller snapshot and advances after a
successful reconnect/live reload; disconnected and inactive profiles do not
show the hint. This deliberately compares sizes only: equal-size replacements
are not detected. The core reads a separate `home/running-config.yaml` snapshot
so a background refresh cannot replace its input while it is starting.
The `startup:` log entries record main readiness, tray readiness, first window
paint, connection readiness and sync completion in milliseconds since process start.

`npm run test:startup` checks scheduler migration/isolation using mocked OS
boundaries, plus main-process lazy-window behavior and startup ordering.
Windows-only `npm run test:startup:scheduler` registers a unique temporary task
pointing to a nonexistent test executable, checks the real Scheduler readback,
idempotency, uninstall cleanup and disabling, and removes the task in `finally`.
It never runs the task or changes installed application startup entries.

Windows installers now require administrator rights before running, including
per-user updates; existing install locations and shortcut identities are retained.
The helper is registered with Manual startup and is started for TUN on demand.
Interactive users receive only the additional service start/stop rights, preserving
the existing ACL. A normal app exit disconnects first, then stops this installation's
helper; closing to the tray keeps it running. Old portable installations may need
one elevated helper repair to migrate their service configuration. A service owned
by another installation is not replaced or stopped.

Update preparation waits for the owned service to stop before replacing files.
Unknown executable paths now block replacement instead of being treated as absent.
On the development host, the legacy CheezyVPN service was Automatic and its ACL
did not grant interactive users start/stop access; its privileged process path was
invisible to an unelevated process query. This explains the permissions obstacle;
the original failing installer was not replayed. Tests mock service mutations, and
installer compilation verifies the actual EXE's `requireAdministrator` manifest.
The running host service was left unchanged during validation.

| Script | Purpose |
|--------|---------|
| `npm run dev` | Dev app |
| `npm run build` | Compile main/preload/renderer |
| `npm run dist:win` | Windows NSIS + zip |
| `npm run fetch-core` | Fetch mihomo sidecar for current go.mod hash |
| `npm run build-core` | Build host mihomo from go.mod locally |
| `npm run build:helper` | Build Go helper |
| `npm run sync-version` | Sync `package.json` version from `app/version.properties` |
| `npm run icons` | Rasterize black OS logos → PNG/ICO for tray & installer |
| `npm run smoke` | Smoke-test mixed-port (core must be running) |
| `npm run typecheck` | TypeScript check |
| `npm run test:controller` | YAML credentials, HTTP auth, reload/profile races and Zashboard setup URL (no real VPN/browser) |
| `npm run test:profile-races` | Subscription refresh versus import, deletion, account replacement, and concurrent refreshes (mock HTTP, isolated temporary profiles) |
| `npm run test:system-proxy` | Windows proxy snapshot, conditional restoration, partial failure/restart recovery, and legacy ownership checks (mock registry; no network changes) |
| `npm run test:subscription-download` | Download deadline, size limits, HTTPS redirects, errors and cancellation |
| `npm run test:traffic-stream` | Stream chunking, deduplication, reset and invalid frames |
| `npm run test:helper-lifecycle` | Client exit, restart, literal paths and one-time repair with OS boundaries mocked |
| `npm run test:installer -- --compile` | Mock service lifecycle/ACL tests and compile both branded installers; assert elevation in the generated EXE manifest (no installation) |
| `npm run test:ui` | After `npm run build`: isolated Electron UI checks with mocked IPC, blocked HTTP(S), temporary preferences and screenshots |

Appearance settings offer English/Russian and system/light/dark themes. Preferences
persist locally; system mode follows OS theme changes. Server lists support search
and sorting, with independent list/grid/carousel group layouts and list/large-grid/small-grid
server layouts that persist locally. Carousel shows a scrolling row of group tabs
and the selected group's servers without expansion controls. Large-grid cards show
`serverDescription` and `type : network` from the active YAML. Search, sort, and
Test all share the Proxies heading row. Layout buttons use icons with tooltips;
list/grid layouts offer expand/collapse all. Carousel tabs support mouse-wheel
and drag scrolling, and server lists leave space below their last item.
Home opens Custom Rules from its rule counter;
the editor includes a quick guide in English and Russian. Logs support search,
filtering and redacted export. Implementation
status and validation limitations are recorded in [the improvement plan](docs/improvement-plan.md).

The **Connections** tab polls the applied Mihomo controller while open, showing
active destinations, process names, matched rule type/value, the complete route
from category groups to the final proxy, download/upload speeds, and elapsed time.
Speeds use byte-counter differences between samples; the first sample shows `—`.
Search covers hosts, IPs, processes, rules and routes. Optional `process-name`
grouping persists locally, with collapsible process groups. Connections without
process metadata appear in **Unknown process**. Controller errors clear stale rows
and retry automatically; disconnecting clears the list.

After `npm run build`, run `npm run preview:connections` for a separate, interactive
window with clearly labelled demo data, no external network access, and temporary
preferences. It does not start the core or change system proxy/TUN settings.
`npm run test:connections` checks rate calculation and runs isolated Electron UI
checks for grouping, search, sorting, themes, narrow layouts and connection states.

On Windows, enabling the system proxy saves its previous address, bypass list,
and enabled state. Disconnect restores these values only while the current
registry values still match the client's writes. Changes made by another app
are preserved. Reconnect after an external change captures a new baseline.
A persistent write-ahead snapshot supports recovery from partial writes; startup
retries restoration when no running core is detected. Installations upgraded
from a version without snapshots can only disable a matching legacy client proxy;
their original settings cannot be recovered retroactively. This restoration
behavior currently applies to Windows; macOS/Linux restoration remains pending.

## Layout

```
desktop/
  src/main/       Electron main: core lifecycle, profiles, proxy, TUN, helper
  src/preload/    Context bridge
  src/renderer/   UI (sidebar shell + pages)
  src/shared/     Shared types
  helper/         Go Windows service + Unix privilege helpers
  scripts/        fetch-core, build-core, build-helper, smoke
  resources/      Bundled core + helper + tray icon
  build/          App icons + NSIS scripts
  electron-builder.yml
```

## Private module (X)

Account/subscription lives in the private repo. Desktop exposes a stable IPC surface in `src/shared/private-api.ts` for overlay integration — see that file.
