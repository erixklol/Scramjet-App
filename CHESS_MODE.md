# Shared Chess-only browser (experimental)

The main Gurt's Games Chess route opens this Scramjet workspace at `/?app=chess`. It selects the managed Chess transport automatically, with no personal-proxy credential entry. A failed or unconfigured managed connection does not fall back to Default or Custom. Ordinary browsing still uses its existing transport. BareMux selections are profile/partition-wide: changing connections in another Gurt's Browser tab in the same partition closes the current frame; use the embedded workspace or retry Chess to reconnect.

## Northflank setup

Start with a staging deployment or restrict access while testing. Add the following runtime variables in Northflank's **secret/environment** configuration (not a build argument, client-side configuration, repository, or source file):

- `CHESS_PROXY_URL`: authenticated HTTP CONNECT proxy URL, in the form `http://USER:PASSWORD@HOST:PORT` (percent-encode reserved characters in credentials). Never place the real value in GitHub.
- `CHESS_PROXY_ENABLED`: `true` to enable the managed route; absent/`false` disables it.
- `CHESS_PROXY_MAX_BYTES`: optional per-process payload-accounting ceiling, default 20,000,000 bytes; the implementation caps the value at 80,000,000. A service restart resets this counter. This is not a provider billing guarantee: TLS and other provider overhead may differ, and additional replicas have their own counters. Use a provider-side data cap and keep the test deployment to one replica.

Without configuration the status endpoint reports disabled and the launcher shows an unavailable message. No residential secret is included in the frontend, browser worker, status response, commits, or error strings. The proxy provider uses HTTP CONNECT, so the proxy authentication hop itself is not encrypted by this protocol; choose a trusted provider/network. The server uses normal destination TLS certificate validation and does not log user credentials or traffic.

## Destination isolation

The managed API is an application-layer HTTPS/WebSocket relay, not a raw residential Wisp/CONNECT tunnel accessible to clients. It validates the actual HTTPS or WSS destination, default secure port, and hostname boundaries before opening requests. `chess.com` and its subdomains are permitted; `chesscomfiles.com` and its subdomains are permitted as assets, not top-level navigation. The exact `challenges.cloudflare.com` hostname permits only the public Turnstile script and challenge-platform resources, including embedded verification frames, not top-level documents, server-side Siteverify calls, WebSockets or arbitrary Cloudflare hosts. This allows the site's real security verification to run unchanged; it does not solve or bypass it. Cloudflare warns that proxying the Turnstile script can break verification, so if the challenge cannot complete in Scramjet, use Chess.com directly in a supported browser. Blocked top-level navigations redirect to `https://www.chess.com/`; other targets and external asset redirects are blocked. Raw Host overrides, proxy authorization headers, nonsecure protocols, lookalike names, IP literals, userinfo and alternate ports are rejected or removed. The server opens destination TLS itself and constrains WebSocket targets independently. Public clients cannot instruct the server to CONNECT to another hostname via this gateway. Same-origin requests, payload limits, active connection bounds, and a small aggregate byte ceiling limit abuse, but an intentionally public feature can still consume its permitted quota.

## Acceptance checks before public use

1. Deploy the app and enable the secret only in the intended test environment. Open `/chess/status` and confirm the two booleans report available. Availability means configured and under the local cap; it does **not** prove provider connectivity.
2. Launch the dedicated Chess tab with a fresh browser profile. Test loading the official home page, assets, navigation and an offsite link; ensure an offsite resource and WebSocket are blocked. Use the separate-tab fallback if the embedding browser restricts service workers, storage, or SharedArrayBuffer.
3. Verify authenticated play and WebSocket connectivity only using an account/test environment you are authorized to use. Check that the provider reports the expected traffic and that connection resets and quota exhaustion fail closed. Third-party sign-in or CAPTCHA may need additional services; do not broaden the allowlist indiscriminately or bypass the site's access controls.
4. Turn `CHESS_PROXY_ENABLED` off immediately after testing if the proxy is not intended for public use. Rotate the test credential before public operation.

Current automated tests use mock credentials, a local rejecting HTTP CONNECT proxy, request/header fixtures, and blocked WebSocket destinations. They do not establish that a specific provider, Northflank, Chess.com's login/live-game services, or cross-origin embedding work in production.

Service logs report fixed categories for policy rejections, connection failures, relay errors and capacity limits (at most once per category per minute per process). They do not contain destinations, credentials, headers or request bodies. A relay error is not proof of a particular upstream security decision. These diagnostics do not change the allowlist, proxy configuration or bandwidth budget.
