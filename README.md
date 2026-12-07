# Lockdown

A minimal self-hosted competition portal for **Proxmox VE QEMU VMs**. Teams sign in through Keycloak, browse folders grouped by tags or Proxmox pools, and use Start, Stop, Reset and an embedded noVNC console. A separate organizer account starts and stops access for all teams.

The published Sites version is an **interactive static demo** with simulated machines and console output. The real integration is the Node server included here; deploy it on a server with HTTPS and network access to your Proxmox cluster. Sites static hosting does not run this Node backend.

## Run the real portal

Requires Node 22.13+ (Node 24 LTS recommended) and a reachable Proxmox VE HTTPS API. No Proxmox admin API token is necessary: each team operates using its own Proxmox ticket and ACLs.

```sh
npm ci
npm run build
cp .env.example .env
```

Edit `.env`:

- `PROXMOX_URL`: the cluster HTTPS origin, for example `https://pve.example.org:8006`.
- `PROXMOX_CA_FILE`: path to the trusted CA certificate for a self-signed/private-CA cluster. TLS verification is always enabled. Do not disable it.
- `PUBLIC_ORIGIN`: the exact origin of the portal, without a trailing slash, e.g. `https://lockdown.example.org`.
- `SESSION_SECRET`: at least 32 random characters. Generate with `openssl rand -hex 32`.
- `ADMIN_USERNAME` and `ADMIN_PASSWORD_HASH`: separate organizer credentials. Hash a password with the command below and copy the result to `.env`. Never pass a password as a command argument.
- `PROXMOX_OIDC_REALM`: Proxmox OpenID Connect realm ID for Keycloak team sign-in. Use the realm ID from **Datacenter → Permissions → Realms**.
- `KEYCLOAK_LOGOUT_CLIENT_ID`: optional client ID for this site's Keycloak logout screen.
- `FOLDER_TAG_ORDER`: comma-separated outer-to-inner tag order; remaining tags sort alphabetically. Proxmox tags themselves have no ordering. `A;B` becomes `A → B`, and a VM with only `A` appears directly in `A` alongside the `B` folder. Untagged VMs appear at the root.
- `TEAM_NAMES_JSON`: optional mapping from Proxmox identities to team display names.

Generate the admin hash without putting the password in shell history:

```sh
read -rs -p 'Admin password (12+ characters): ' LOCKDOWN_ADMIN_PASSWORD
printf '%s' "$LOCKDOWN_ADMIN_PASSWORD" | node scripts/hash-password.mjs
unset LOCKDOWN_ADMIN_PASSWORD
```

Then run:

```sh
npm start
```

Put the portal behind your HTTPS reverse proxy, set `TRUST_PROXY_HOPS` to your actual proxy count, and retain `COOKIE_SECURE=true`. Proxy HTTP and WebSocket upgrades to port 3000, disable buffering for `/api/events`, and use a read timeout longer than 90 minutes. For local HTTP development only, use `COOKIE_SECURE=false`, `TRUST_PROXY_HOPS=0`, and `PUBLIC_ORIGIN=http://localhost:3000`.

Example Nginx `location` inside your existing HTTPS server block:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 100m;
}
```

Bind to `HOST=127.0.0.1` if your reverse proxy runs on the same host. Keep the Node port and Proxmox management API inaccessible to blue-team guest networks. Teams with direct Proxmox UI/API access could bypass the portal competition gate, so restrict management access to the portal host and organizers during competition. Preserve `data/` across restarts; it contains the SQLite competition state, encrypted sessions, and audit log. Back up the database and secret securely. Run **one Node process/replica**; this version is not a multi-node deployment.

## Proxmox access setup

Create a per-team user/group, grant access **only to that team's VMs** (or a dedicated pool), and give the role these privileges:

- `VM.Audit`: list/read the assigned machines.
- `VM.PowerMgmt`: start, stop, reset.
- `VM.Console`: create a VNC console.

Do not grant team users datacenter-wide access, VM configuration, storage, migration, snapshot, or administrative privileges. Listing is done using the team's ticket, and every VM action/console request rechecks the VM and required privilege. Tags control presentation, **not authorization**. A team can only see machines its Proxmox account is permitted to list.

Teams sign in through Keycloak and use the assigned Proxmox VM permissions. The organizer uses the portal's separate credentials. LXC terminals are not included in this QEMU-focused version.

### Keycloak team sign-in

1. Set `PROXMOX_OIDC_REALM` to the ID of the **OpenID Connect** realm configured in Proxmox for the event.
2. Set `PUBLIC_ORIGIN` to the exact URL origin participants open for the portal. For shared access, use the HTTPS reverse proxy configuration above with `COOKIE_SECURE=true`.
3. Have the Keycloak administrator add `<PUBLIC_ORIGIN>/api/sso/callback` to **Valid Redirect URIs** on the existing Keycloak client used by that Proxmox realm. Keep its existing redirect entries. For example, for `https://lockdown.example.org` the complete URI is `https://lockdown.example.org/api/sso/callback`.
4. Restart the portal and try **Sign in with Keycloak**. After Keycloak sign-in, the portal exchanges the authorization code through the same configured Proxmox endpoint and uses the resulting team ticket with its existing VM permissions. Use an endpoint that routes both requests to the same node. If Keycloak reports an invalid `redirect_uri`, compare the exact URL with its client settings.
5. Register the portal homepage (for example, `https://lockdown.example.org/`) under **Valid Post Logout Redirect URIs** on the client used for logout. When a team clicks **Sign out**, the portal ends its session and sends the browser to Keycloak to end the SSO session. Complete any Keycloak confirmation prompt before signing in as another team. This also ends the current Keycloak browser session used by other applications.

To give each portal its own **Back to Application** link on the logout confirmation screen, create an OpenID Connect client for that portal in the same Keycloak realm. Disable its authentication grants and set both **Home URL** and **Valid Post Logout Redirect URIs** to the portal homepage, including the trailing slash. Set `KEYCLOAK_LOGOUT_CLIENT_ID` to that client's ID on the portal server and restart. The portal uses the configured client for logout and the Proxmox OpenID Connect realm for sign-in. A blank setting uses the Proxmox client for logout as well.

### Diagnosing connection delays

The portal logs failed Proxmox requests with the API path, elapsed time, and phase. `tcp` means a TCP connection was still pending, `tls` means the TLS handshake was pending, `response` means the portal was waiting for HTTP response headers, and `body` means headers arrived. Look for `ETIMEDOUT`, `ECONNRESET`, or the upstream HTTP status. GET and OpenID requests get one retry for transient failures before the TCP connection is established. Both attempts use the configured Proxmox node.

Set `LOG_LEVEL=debug` in `.env` or launch with `LOG_LEVEL=debug bash run-debian.sh` for request timings, inventory counts, event stream and console connection changes, and process health. Open the portal with `?debug=1` and show verbose messages in the browser Console for browser request timings, inventory refreshes, retries, and session events. Use `?debug=0` to turn browser diagnostics off. The browser's request ID matches the `[portal]` and `[proxmox]` lines for that HTTP request. TCP, TLS, and header times are milliseconds from the start of the attempt. Reused connections have no new TCP or TLS timing. Diagnostic lines exclude credentials, clipboard content, OIDC parameters, and console tickets.

## VM folders

In the **organizer panel**, choose **Group VM folders by → Tags / Pools**. This is one shared setting for the entire portal; blue teams cannot change it. The choice is saved in the database and applied to all teams live, including users who are already signed in. Changing it rearranges the sidebar without disconnecting the selected VM console or changing competition access. Tags are the default for new and existing installations.

Folders start collapsed in both modes. Click a folder to expand it; opened folders stay open during live inventory updates and reset to collapsed when you reload or sign in again.

In pool mode, tags are ignored. Each Proxmox resource pool is a single top-level folder, even when its name contains `/`. Pools and their VMs sort naturally by name (e.g. Team 2 before Team 10); identical VM names use VM ID. VMs without a pool appear at the root. Only pools containing visible VMs are shown, using the existing permission-filtered inventory with no extra Proxmox API calls or pool administration permissions.

## Competition behavior

- The competition starts **locked** on first deployment. State persists across restarts.
- Teams can sign in before the start. They see a waiting overlay with their team name.
- Organizer start unlocks teams in real time using server-sent events.
- Organizer stop blocks list/action/console endpoints and closes active console WebSockets. VMs continue running. An already dispatched Proxmox power operation cannot be recalled.
- Each console URL uses a short-lived, single-use nonce, bound to the portal session and competition revision. The server proxies the Proxmox WebSocket and authenticates upstream; it does not redirect browsers to the management UI.
- A lost competition event connection pauses team UI access and disconnects the browser console. Server authorization remains authoritative.
- On reload, the browser can display a recent VM list from the same tab, session, and competition revision while current status loads. A successful empty response clears the saved list. Live inventory enables machine controls.
- Sessions expire after 90 minutes (within the usual Proxmox ticket lifetime); teams sign in again. Organizer sessions use the same lifetime. Tickets are encrypted with AES-256-GCM in SQLite; passwords are not retained. Rotate the session secret to invalidate stored sessions after an event.
- Stop means **hard power-off** and Reset means **hard reboot**. Both require confirmation and can lose unsaved guest data.
- Actions are retained in the server audit log. Activity dashboards and resource meters are deliberately omitted from the interface.

## Console and clipboard

The bundled `@novnc/novnc` client provides live keyboard/mouse/display access, fullscreen, reconnect, and Ctrl+Alt+Delete. The build disables the optional WebCodecs H.264 probe to work around a top-level-await defect in the 1.6.0 npm CommonJS package; standard QEMU VNC encodings remain available. Open Console options → Clipboard to send up to 100 words of text to the focused VM field. Text is sent as keystrokes, so line breaks can submit commands in a shell. Receiving clipboard contents depends on the VNC server.

**Console options → Local cursor** is on by default and saved in the browser. The console shows the local pointer alongside pointers drawn in the VM display. When the VNC server provides a visible cursor image, the console uses that image for the pointer.

## Demo

The static `dist/` output detects the absence of the API and labels itself as a demo. Credentials:

- Team: choose **Enter as demo team**.
- Organizer: `organizer` / `lockdown-demo`

Use Sign out, then Organizer sign in (or Team sign in) to switch roles. Demo start/stop also syncs between tabs in the same browser via local storage. Demo VM operations and terminal commands are simulated; no infrastructure is contacted. Local demo session data is not production storage. The real Node backend never accepts these demo credentials unless you deliberately configure matching real accounts.

## Validate

```sh
npm run check
npm test
npm run build
```

Tests cover tag nesting, flat pool grouping, natural pool/VM sorting, unpooled VMs, session-scoped inventory, organizer-only settings, live team updates, persistence across restarts, and migration of an existing competition database.

An earlier live-cluster test listed five assigned QEMU VMs and received framebuffer data over a noVNC WebSocket. That test also confirmed that Proxmox reports non-propagating grants as `0` in `/access/permissions`. Validate power operations and guest clipboard support on a disposable practice VM before your event.
