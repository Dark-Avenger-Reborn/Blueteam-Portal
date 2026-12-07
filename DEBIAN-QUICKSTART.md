# Run UB Lockdown Portal on Debian

The launcher targets Debian 12 and 13 on amd64 and arm64. It can reuse Node.js 24 and npm if already installed. On first run it downloads the official Node.js 24 binary into this project when needed, checks the archive against the Node.js release checksum, installs the locked npm dependencies, and builds the portal.

## Install and launch

Open a terminal in the download folder. Install the prerequisites as an administrator, then run the portal under your regular account.

```bash
sudo apt update
sudo apt install -y curl ca-certificates xz-utils
tar -xzf lockdown-portal-debian.tar.gz
cd lockdown-portal-debian
bash run-debian.sh
```

Enter the Proxmox HTTPS origin, including the port where necessary, such as `https://cdr-debug.cse.buffalo.edu:8006`. If your server uses a private CA, copy the trusted PEM to Debian and enter its absolute path when prompted. Choose an organizer password of at least 12 characters.

Open [http://localhost:3000](http://localhost:3000) on the Debian machine. Use **Organizer sign in** with username `organizer` and your chosen password, then click **Start competition**.

Teams sign in through Keycloak. Set `PROXMOX_OIDC_REALM` to the Proxmox OpenID Connect realm ID in `.env`. The Keycloak client configured for that realm must allow your exact portal callback URL, `<PUBLIC_ORIGIN>/api/sso/callback`. See **Keycloak team sign-in** in `README.md` for setup.

## Choose VM folders

In the **organizer panel**, set **Group VM folders by** to **Pools** for flat Proxmox pool folders, or **Tags** for the existing tag hierarchy. The choice applies to all teams immediately and survives restarts. Blue teams cannot change it. VM names sort naturally inside each pool. VMs without a pool stay at the root.

After updating an existing checkout, run `npm run build` before restarting so the browser receives the new selector.

## Open it from a different computer

The default listener is local to Debian. If Debian is a remote server, run this on your computer, leave the SSH session open, then visit [http://localhost:3000](http://localhost:3000) there.

```bash
ssh -N -L 3000:127.0.0.1:3000 your-user@your-debian-host
```

For shared access during a competition, use the HTTPS reverse proxy instructions in `README.md`.

## Move an existing installation

Stop the old portal first. Copy its `.env` and `data/` into this extracted folder. Copy the trusted CA separately if you use one, and update the CA and database paths in `.env` if their locations changed. Run `bash run-debian.sh` to start. Retaining the existing configuration and database carries over the organizer password and competition state.

Press `Ctrl+C` to stop the portal. Run `bash run-debian.sh` again to restart it.
