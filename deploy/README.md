# Deploy

Caddy in front of the status page. Debian 12 examples. Nothing here installs packages or starts services.

Audio stays on TCP `:47000`. WebRTC UDP is not proxied.

## Caddy

`deploy/caddy/Caddyfile` is the LAN default. Caddy listens on `:443`, redirects `:80` to `https://`, and proxies HTTP and WebSocket to `127.0.0.1:8080`.

The certificate covers `solocast` and `solocast.local` (`tls internal`). Open whichever name resolves. A public automatic-HTTPS site is commented in the same file. Do not leave both site blocks active.

`deploy/caddy/caddy.service` is only for a manual `/usr/bin/caddy` install. The Debian package already ships an equivalent unit. Do not overwrite `/lib/systemd/system/caddy.service`.

## Install

Install `caddy` from the official Cloudsmith stable repo: <https://caddyserver.com/docs/install#debian-ubuntu-raspbian>. That creates the `caddy` user and the packaged unit.

```bash
cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile
```

Run the app with `--bind 127.0.0.1`. Do not set `NS_TLS_CERT` / `NS_TLS_KEY` or `--tls-cert` / `--tls-key`.

```bash
caddy validate --config /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy
```

Open TCP 443 on the LAN. TCP 80 is only the redirect. Internal certificates do not need public port 80. UDP 443 is optional (HTTP/3). Do not publish 8080.

## Names

From a client:

```bash
getent hosts solocast
getent hosts solocast.local
```

`solocast.local` needs mDNS (Avahi on Debian). Bare `solocast` needs LLMNR, a search domain, or a hosts entry. Use the name that resolves.

## Trust the local CA

On the server, `caddy trust` only affects that machine, and only if it sees the `caddy` user’s data dir. The root is usually:

`/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`

Copy that file to each client and install it as a trusted root.

## Manual binary

Skip this if the package is installed.

Create system user `caddy` with home `/var/lib/caddy`. Install the binary at `/usr/bin/caddy`. Copy `deploy/caddy/caddy.service` to `/etc/systemd/system/caddy.service`, then `systemctl daemon-reload`.

## Public site

Comment the LAN block. Replace `example.com`. Uncomment the public block. Allow inbound TCP 80 and 443 from the internet so ACME can run.

## Failure modes

- Name not on the cert, or name does not resolve: mismatch or no connection.
- Local CA not installed on that client: browser warning. Cast stays blocked until the page is HTTPS.
- `caddy trust` as the wrong user: trusts a different CA than the one Caddy serves.
- Both site blocks active: they fight over `:443`.
- Port 443 taken: Caddy will not start. Port 80 taken only breaks the redirect.
- App still on `0.0.0.0:8080`: `http://<lan-ip>:8080` bypasses TLS. Bind `127.0.0.1`.
- App TLS also on: `reverse_proxy` to `http://127.0.0.1:8080` fails.
- Overwriting the packaged unit can drop its AppArmor profile and later `apt` updates.
- `example.com` left unchanged, or DNS does not point at the host: ACME fails. Stay on the LAN site.
