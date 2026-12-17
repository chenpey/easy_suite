# Security model and limitations

`dsh-cloudflare-remote` makes a DSH Web UI reachable through Cloudflare Tunnel
and Cloudflare Access. DSH has local file and terminal access, so an admitted
browser is a full owner. Treat this as remote administration access.

## Trust chain

```
browser --TLS--> Cloudflare Edge + Access --encrypted tunnel--> cloudflared
       --loopback HTTP--> DSH webServer
       --Host/Origin/sec-fetch-site fence--> Connection
       --Cf-Access-Jwt-Assertion / CF_Authorization--> this plugin's Provider
       --verified claims + allowedIdentities--> owner PeerScope
```

The plugin relies on DSH's source fence and on its own Access-token
verification. It deliberately does **not** stand in front of DSH as a proxy,
rewrite `Host`/`Origin`, inject the DSH launch token, or replace the existing
Token Provider.

## What the plugin checks

1. **Source** (DSH Connection, before this plugin): Host must be loopback, the
   listener's bind address, or a `trustedHosts` authority; an attached Origin
   must match it; cross-site Fetch Metadata is refused. The operator sets
   `--trusted-host` (Web profile) or `connection.trustedHosts` in the profile
   patch (Desktop). The plugin only probes this on startup and refuses to run
   when a credential-free probe returns 403.
2. **Token provenance**: Access signs a per-application token (`aud` is the
   application's AUD tag). The plugin reads `Cf-Access-Jwt-Assertion` first and
   falls back to every `CF_Authorization` cookie (needed because a WebSocket
   upgrade can lack the header). Unsigned identity headers are ignored.
3. **Signature**: RS256 only; `kid` must name an RSA signing key in the team's
   `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` JWKS (`keys`,
   `use` sig if present, `alg` RS256 if present). The public key is cached as a
   Node KeyObject. Verification uses `node:crypto`; no JWT library is loaded.
4. **Claims**: `iss` equals the normalized team origin; `aud` contains the
   configured Application Audience; `exp` is in the future (plus
   `clockSkewSeconds`, default 30, 0–120); `nbf`/`iat` are not in the future
   beyond that skew; `sub` is non-empty.
5. **Authorization allowlist**: one of `allowedIdentities` must match: exact
   email (case-insensitive), `@domain` against the email domain, or
   `sub:<subject>` against the JWT `sub`. Entries are validated when the plugin
   is enabled and at least one is required. Cloudflare Access **service
   tokens are not supported**: their JWT has an empty `sub` and no `email`, so
   the `sub` requirement rejects them before the allowlist is consulted.
6. **Sessions**: one Peer per `iss|aud|sub|iat|exp` login. It is reused for the
   same Access login; a new token (new `iat`) starts a new Peer. At most 32
   sessions are cached; when full, the earliest-expiring Peer is fully released
   (dispose, cached entry removed, sockets destroyed) before a new one is
   created. At `exp` the same release happens. An externally aborted Peer is
   removed from the cache. Unload/dispose releases every Peer and timer.
7. **WebSocket lifetime**: sockets whose admitted `peer` is owned by this plugin
   are tracked through the `webserver/upgrade` waterfall and destroyed by the
   same `release()` path on expiry, eviction, or unload.

A token that does not pass any of these checks yields 401 (or 403 when DSH's
source fence fails first). The plugin never falls back to an anonymous or loopback
identity.

## Secrets

- **Tunnel token**: stored by the operator in a file (recommended mode 0600);
  its path is in the profile config. The plugin reads it at activation, passes
  it only in the child's `TUNNEL_TOKEN` environment when token mode is used,
  and never puts it in argv, logs, or the temporary ingress config. Logging
  only records state transitions and exit codes; raw cloudflared stdout/stderr
  is kept in an 8 KiB in-memory ring and never forwarded to the DSH logger.
- **Child environment**: every ambient `TUNNEL_*` variable is tombstoned and
  `TUNNEL_LOGLEVEL=info` is pinned, so an inherited debug loglevel, logfile,
  metrics listener or credentials variable cannot change child behavior.
  (DSH's subprocess service also removes credential-shaped ambient variables.)
- **Local credentials file**: local tunnel mode uses cloudflared's standard
  credentials JSON; the plugin only checks it is a readable file. The temporary
  ingress config references that path and is written 0600 inside a 0700
  directory removed after the child exits.
- **No Cloudflare API token** is requested or stored. No DSH credential record
  is written. No persistent plugin state exists.
- Cloudflare edge traffic is visible at Cloudflare. Protect the Cloudflare
  account (strong MFA / hardware key, scoped API tokens, minimal dashboard
  users) and the host itself.

## Failure behaviour

- Disabled (`enabled:false`, the default after installation) does nothing.
- Invalid config or a 403 trust probe fails plugin activation; no Provider and
  no tunnel are started.
- A JWKS fetch failure leaves zero keys: all requests fail closed until a retry
  succeeds. Failed refreshes keep previously valid keys. Unknown `kid` triggers
  a throttled background refresh while the current request is refused.
- cloudflared restarts with capped backoff (1 s → 30 s), reset after 60 s of
  uptime; stopping or unloading does not restart it. If the child cannot be
  confirmed exited it is terminated twice, a warning is logged, and the
  temporary directory is intentionally kept (not removed while in use).
- Normal stop/unload and DSH SIGTERM run the cleanup effect. A DSH **SIGKILL,
  crash, fatal OOM or power loss** cannot run it, so a cloudflared child may
  survive with its tunnel credentials. Check `pgrep -fl cloudflared` and stop a
  leftover process manually; for a hard guarantee run DSH (and cloudflared)
  under an external supervisor such as systemd or launchd.
- The plugin requires DSH's plain-HTTP listener; bind it to loopback (the
  plugin checks `protocol === 'http:'` but does not enforce the bind address).
  If DSH serves TLS itself (`--tls-cert`/`--tls-key`), activation is refused:
  the loopback certificate would not match the public hostname and cloudflared
  would return 502. Let Cloudflare terminate TLS.

## Deliberate limitations

- **All Access users are owners.** There is no read-only role, per-user data
  isolation, or interface-level WAF. DSH's current Principal model in this
  composition has only `owner`. Use cloud sessions/sharing (Liveshare view)
  when someone needs read-only access. A path blocklist is not a security
  boundary: DSH's Remote API is RPC-shaped and changes between releases.
- **No device-list entry.** These Peers are created by this plugin, not by the
  Token/Remote connection providers, so DSH's Devices page cannot sign them out
  individually. Revocation paths: end the Cloudflare Access session / change
  the Access policy, change `allowedIdentities` and reload the plugin, disable
  the plugin, or stop DSH. New requests stop immediately; an already-established
  WebSocket lives only until the token's `exp` (and is then destroyed by the
  plugin).
- **Access session expiry**: after a token expires the browser must
  re-authenticate at Cloudflare Access and usually refresh the page; a
  WebSocket reconnect cannot perform the interactive login. Choose an Access
  Session Duration appropriate to your risk.
- **Cloudflare can read plaintext** passing through its edge (including prompts,
  files and terminal output). For data that may not be seen by Cloudflare, use
  an end-to-end WireGuard/Headscale design instead.
- **Tunnel token / credentials leakage**: any holder can run another connector
  for the tunnel and, after the user authenticates to Access, present a fake
  origin. Keep the token in a 0600 file, rotate it if exposed, and do not commit
  it. Tunnel tokens grant no ability to change Access policies; an account or
  API-token compromise does.
- **No auto-update** of cloudflared and no automatic Cloudflare resource
  creation. Install updates from official sources.
- **Version coupling**: the plugin is built against DSH 0.3.x's documented
  extension points (`connection.authentication`, `webserver/upgrade`,
  `webServer.getOrigin`, `subprocess`, Cordis `inject`, Config schema); the
  Web profile has been verified on 0.3.0-rc.2 and 0.3.0-rc.3. DSH version
  refusal is enforced by `engines.dsh` (`^0.3.0-rc.2`, which admits 0.3.x and
  rejects 0.4.0); behaviour changes in a future DSH release require re-running
  the test and isolated e2e suites.
- **Not verified live here**: real Cloudflare Access login/tunnel, whether the
  WebSocket upgrade carries the assertion header (cookie fallback exists),
  the edge idle timeout versus DSH's 2 s WebSocket Ping, Desktop profile runtime
  and Windows. Follow README §7 to accept on your own deployment.
