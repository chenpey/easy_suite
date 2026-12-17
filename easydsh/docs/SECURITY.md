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
   patch (Desktop), or lets the settings page do it: saving with remote access
   enabled appends `publicHostname` to the effective `trustedHosts` array and
   writes the list back as a static array. `publicHostname` is normalized to a
   bare hostname (a pasted http(s) root URL is reduced to its hostname) before
   it is stored or compared. The plugin still probes this on startup and
   refuses to run when a credential-free probe returns 403.
2. **Token provenance**: Access signs a per-application token (`aud` is the
   application's AUD tag). When `Cf-Access-Jwt-Assertion` is present it is the
   only candidate (a failed header is not retried against cookies). Only when
   the header is absent does the plugin fall back to at most three distinct
   `CF_Authorization` cookies (needed because a WebSocket upgrade can lack the
   header). Multiple Cookie header values (joined with `; `) and mixed-case
   plain header keys are handled. Unsigned identity headers are ignored.
3. **Signature**: RS256 only; `kid` must name an RSA signing key in the team's
   `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` JWKS (`keys`,
   `use` sig if present, `alg` RS256 if present). The public key is cached as a
   Node KeyObject; keys below 2048 bits are ignored, and tokens larger than
   8 KiB are rejected before decoding. Verification uses `node:crypto`; no JWT
   library is loaded.
4. **Claims**: `iss` equals the normalized team origin; `aud` contains the
   configured Application Audience; `exp` is in the future (plus
   `clockSkewSeconds`, default 30, 0–120); `nbf`/`iat` are not in the future
   beyond that skew; `sub` is non-empty. The team domain must be a DNS name
   using the standard https port 443: IP literals, loopback hostnames and
   non-443 ports are rejected before any JWKS request.
5. **Authorization allowlist**: when `allowedIdentities` is non-empty, one
   entry must match: exact email (case-insensitive), `@domain` against the
   email domain, or `sub:<subject>` against the JWT `sub`. Entries are
   validated when the plugin is enabled. An empty list accepts every identity
   that the Access application admits (signature, issuer and audience are
   still required). Cloudflare Access **service tokens are not supported**:
   their JWT has an empty `sub` and no `email`, so the `sub` requirement
   rejects them before the allowlist is consulted.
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

## Settings API

The optional `cloudflare-remote-admin` row registers `/cloudflare-remote/api`
with `auth:'required'`. DSH's Host/Origin/sec-fetch-site fence and credentials
source check run before the handler. The handler additionally requires
`peer.principal.kind === 'owner'`; any other admitted Peer gets a JSON 403, and
an anonymous request gets DSH's 401. The route only accepts same-origin JSON
(415 for another content type, 413 above 64 KiB) and exposes just the
whitelisted form fields and token presence/source, never token material or
`tunnelTokenFile` contents.

Saving is allowed only when the request did not arrive through Cloudflare:
requests with `cf-ray`, `cf-connecting-ip` or `cf-access-jwt-assertion`, or
whose Host equals the public hostname, are read-only (GET is allowed, POST is
403). A main-plugin reload restarts cloudflared and would cut the current
tunnel request. Saves validate first, then update DSH Credentials,
`connection.trustedHosts` (if needed) and the main config in that order. If a
later step fails, the original stored token or its absence is restored, the
`connection.trustedHosts` value returns to its prior shape (including a raw
`!!js` expression or absence) or, for an existing list, only the hostname added
by this save is removed from the latest list while other fields are kept, and
the main plugin is reloaded only when the rollback may have restarted an
active plugin with the new token (a rejected schema edit does not). If
compensation or a required reload fails the API reports `partial: true` with
details (`credentials`, `connection.trustedHosts`, or `reload`); the UI then
re-reads the live state (keeping the partial error visible) so no stale token
source or trust hint is shown. An oversized body is refused as soon as the
declared length or streaming cap is crossed (413, `connection: close`).

The same admin row also registers `POST /cloudflare-remote/api/provision` with
the same owner check, same-origin JSON content type, 64 KiB body limit and
non-Cloudflare-origin save guard. With an optional `apiToken` (or the stored
`CLOUDFLARE_API_TOKEN` credential) it calls the Cloudflare API v4 to resolve
the zone/account (an empty public hostname uses `dsh.<zone>` when the token
can see exactly one active zone), read the Zero Trust team domain, create a
self-hosted Access application with an inline Allow policy when none exists
for this hostname (an existing self-hosted application is reused with its
policies left unchanged; the response flags that requested identities were not
synced), find-or-create a Tunnel and its ingress rule, and create or update
the tunnel CNAME. It then runs the same validated save path as the settings
form and stores a pasted API token in DSH Credentials (a token resolved from
the environment or existing credentials is never copied to disk implicitly).
The token is sent only in
the Authorization header to Cloudflare and is never included in an API
response. A failed Cloudflare call leaves any resources already created in
place so a later retry finds and reuses them. Same-name DNS records are
validated before the first Cloudflare write; a second read before the ingress
write catches records added meanwhile. A conflicting record stops the setup
without touching existing routes.

## Secrets

- **Tunnel token**: the settings page stores it in DSH Credentials under the
  ref `CLOUDFLARE_TUNNEL_TOKEN` (the same name also works as an environment
  variable or `.env` entry; DSH reports the source as env/project-env/user-env).
  An older deployment may keep it in `tunnelTokenFile` instead: the plugin reads
  it only as a readable regular file capped at 64 KiB (the settings status check
  uses the same bounded reader). The read uses a non-blocking open plus fstat,
  refuses symlinks (`O_NOFOLLOW`, or `lstat` where unavailable), rejects a FIFO
  or device without hanging, and on POSIX requires the file to be owned by the
  current user (or root) and not writable by group/other (mode `0o022` fails
  activation). Other group/other permission bits (e.g. group-read) only produce
  a security warning; a `0600` mode is recommended. The read buffer is zeroed
  after use. The plugin reads it at activation, passes it only in the child's
  `TUNNEL_TOKEN` environment when token mode is used, and never puts it in argv,
  logs, the temporary ingress config, the profile patch or an API response. The
  settings input is a password field and is never prefilled with a saved value.
  Logging only records state transitions and exit codes; raw cloudflared
  stdout/stderr is inspected only until the connection is observed, keeping at
  most an 8 KiB in-memory ring and never forwarding it to the DSH logger. The
  settings page can explicitly clear only the stored DSH Credentials value;
  env/.env and the legacy file are never modified.
- **Child environment**: every ambient `TUNNEL_*` and `CLOUDFLARE_*` variable
  is tombstoned case-insensitively and `TUNNEL_LOGLEVEL=info` is pinned, so an
  inherited debug loglevel, logfile, metrics listener, credential or API-token
  variable cannot reach cloudflared.
  (DSH's subprocess service also removes credential-shaped ambient variables.)
- **Local credentials file**: local tunnel mode uses cloudflared's standard
  credentials JSON; the plugin checks it is a readable regular file, refuses
  symlinks, and on POSIX requires current-user/root ownership with no
  group/other write bit (`0o022`). The temporary
  ingress config references that path and is written 0600 inside a 0700
  directory removed after the child exits.
- **Cloudflare API token (optional, one-click setup)**: stored in DSH
  Credentials under `CLOUDFLARE_API_TOKEN` (an environment or `.env` value of
  the same name also works). The settings input is a password field and is
  never prefilled. The token is used by the owner-only provisioning endpoint;
  the owner-only config save endpoint can also accept it to persist it
  without calling Cloudflare. The settings response reports the token source,
  and the UI offers clearing only when it is stored in DSH Credentials. It goes only into the `Authorization: Bearer`
  header of requests to the Cloudflare API; it is not written to the profile
  patch, returned to the browser or logged. Cloudflare error messages are
  returned without the token. The token can create or delete Access applications, Access policies,
  Tunnels and DNS records in its scope, so create it as a scoped Custom API
  Token limited to one account and the target zone (see
  `docs/preparation-guide.md`). When it has to create a new Access application
  and `allowedIdentities` is empty, one-click setup reads the account email
  from `/user` and uses it only to build the Allow policy (requires
  `User Details Read`). An existing Access application keeps its policies.
- **Provisioning is find-or-create**: the Access application is looked up by
  hostname (`domain` / public destination), the Tunnel by its deterministic
  name `easydsh-<hostname>` and the DNS CNAME by record name and target. A
  same-named record pointing elsewhere is reported as a conflict and not
  overwritten. Existing tunnel ingress rules for other hostnames, path rules
  and the catch-all rule are preserved, and the published hostname rule is
  placed before any wildcard rule. The plugin does not delete Cloudflare
  resources automatically; cleanup is an explicit operator action.
- A `credentialRevision` string is kept in the main config only as an internal
  reload trigger and is not a secret; DSH Credentials is the only credential
  record the settings page writes.
- Cloudflare edge traffic is visible at Cloudflare. Protect the Cloudflare
  account (strong MFA / hardware key, scoped API tokens, minimal dashboard
  users) and the host itself.

## Failure behaviour

- Disabled (`enabled:false`, the default after installation) does nothing.
- Invalid config or a 403 trust probe fails plugin activation; no Provider and
  no tunnel are started. A settings save that reaches main-plugin activation and
  fails after earlier writes triggers the compensating rollback described under
  Settings API; a failed save never reports success.
- A JWKS fetch failure leaves zero keys: all requests fail closed until a retry
  succeeds. Failed refreshes keep previously valid keys only up to the maximum
  stale grace period (24 h); beyond that the cached keys are cleared. Unknown
  `kid` triggers a throttled background refresh while the current request is
  refused. A probe that gets a 2xx/3xx instead of DSH's 401/403 (or an
  untrusted-host 403) refuses activation rather than exposing the tunnel.
- cloudflared restarts with capped backoff (1 s → 30 s, with jitter), reset
  after 60 s of uptime; stopping or unloading does not restart it. If the child
  does not exit after two terminate attempts, SIGKILL is attempted and exit is
  waited for again. A confirmed exit still removes the temporary directory;
  only when the child still cannot be confirmed exited is a warning logged and
  the temporary directory intentionally kept (not removed while in use).
- Normal stop/unload and DSH SIGTERM run the cleanup effect. A DSH **SIGKILL,
  crash, fatal OOM or power loss** cannot run it, so a cloudflared child may
  survive with its tunnel credentials. Check `pgrep -fl cloudflared` and stop a
  leftover process manually; for a hard guarantee run DSH (and cloudflared)
  under an external supervisor such as systemd or launchd.
- The plugin requires DSH's plain-HTTP listener; bind it to loopback (the
  plugin checks `protocol === 'http:'` and logs a warning when
  `webServer.getOrigin()` is not a loopback host, but does not enforce the bind
  address).
  If DSH serves TLS itself (`--tls-cert`/`--tls-key`), activation is refused:
  the loopback certificate would not match the public hostname and cloudflared
  would return 502. Let Cloudflare terminate TLS.

## Deliberate limitations

- **All Access users are owners.** There is no read-only role, per-user data
  isolation, or interface-level WAF. This plugin's Provider creates only owner
  Peers. Other authentication providers can admit other principal kinds in
  DSH; the settings API explicitly rejects every non-owner Peer. Use cloud
  sessions/sharing (Liveshare view) when someone needs read-only access. A path
  blocklist is not a security boundary: DSH's Remote API is RPC-shaped and
  changes between releases.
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
  origin. Keep the token in DSH Credentials (or a 0600 legacy file), rotate it
  if exposed, and do not commit it. Tunnel tokens grant no ability to change
  Access policies; an account or API-token compromise does.
- **No auto-update** of cloudflared. One-click setup can create Access
  applications and policies, Tunnels and DNS records through the Cloudflare
  API token, and that token grants broad control over its account/zone scope;
  the plugin never deletes Cloudflare resources, and cleanup is an explicit
  operator action. Install cloudflared updates from official sources.
- **Version coupling**: the plugin is built against DSH 0.3.x's documented
  extension points (`connection.authentication`, `webserver/upgrade`,
  `webServer.getOrigin`, `subprocess`, `credentials`, `configEditor`, `slots`
  and `locale`, Cordis `inject`, Config schema); the Web profile has been
  verified on 0.3.0-rc.2 and 0.3.0-rc.3 (the 0.2.0 settings UI was verified on
  0.3.0-rc.3). DSH version refusal is enforced by `engines.dsh`
  (`^0.3.0-rc.2`, which admits 0.3.x and rejects 0.4.0); behaviour changes in a
  future DSH release require re-running the test and isolated e2e suites. The
  Client settings page has only been verified in the HTTP Web UI, not in the
  Electron file:///IPC carrier.
- **Not verified live here**: real Cloudflare Access login/tunnel, whether the
  WebSocket upgrade carries the assertion header (when the header is absent a
  bounded `CF_Authorization` cookie fallback is used; when it is present it is
  authoritative and a failed header is not retried against cookies), the edge
  idle timeout versus DSH's 2 s WebSocket Ping, Desktop profile runtime and
  Windows. The settings page was driven in an isolated HTTP Web profile with
  headless Chrome and its API was exercised on real isolated DSH processes; the
  Cloudflare-origin read-only branch was exercised by adding the `cf-ray`
  header locally, not on a live tunnel. Follow the manual configuration section
  in README.md to accept on your own deployment.
