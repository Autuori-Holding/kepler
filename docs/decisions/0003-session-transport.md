# 0003: Session transport

- **Status:** Accepted (browser cookie shipped 2026-12-19; live events still wait for their own change)
- **Date:** 2026-12-08

## Context

The current API authenticates with a random bearer token. The web client keeps it in
`sessionStorage`, which clears when the tab closes but is readable by any script running on the
origin. Browser `EventSource` cannot send an `Authorization` header, so live run events cannot use
the same token without putting it in a URL.

## Decision

Adopt two transports for the same server-side session model:

- **Browser:** `HttpOnly`, `Secure`, `SameSite=Strict` cookie, with a CSRF token for state-changing
  requests. The token is never readable by JavaScript.
- **API clients:** `Authorization: Bearer <token>`, unchanged.

The session store keeps only hashes. Login sets the cookie and still returns a bearer token for
non-browser clients. Logout clears both. Live events authenticate with the cookie.

## Consequences

- CORS must allow credentials for the configured origin.
- The web client removes token storage and sends `credentials: 'same-origin'`.
- CSRF protection is required on POST, PATCH and DELETE.
- Rate limiting and an authentication audit log land with the same milestone.

Until this is accepted, the current bearer session is the supported transport and the web client
does not use server-sent events.

## As built

- The cookie is `kepler_session`, `HttpOnly`, `SameSite=Strict`, `Path=/`, thirty days like the
  session, which is pushed out again when it is used (at most once a day) and ends half a year after
  sign-in whatever happens. A page that restores its session from the cookie renews the cookie too. It holds the same token a bearer client sends, so the store still keeps only hashes. It
  gets `Secure` when the request arrived over HTTPS (`X-Forwarded-Proto`) or when
  `KEPLER_COOKIE_SECURE=true`.
- One layer (`api/session_cookie.rs`) turns the cookie into an `Authorization` header when the request
  has none, so no route changed. A request that carries `Authorization` is never touched.
- CSRF: instead of a token, a request that changes state and relies on the cookie must carry the
  `X-Kepler-Client` header the client already sends. A cross-site page cannot send it without a
  preflight, and the server's CORS answer does not allow it. When the browser sends `Sec-Fetch-Site`
  it must be `same-origin`; without it, an `Origin` must match `Host`. Together with `SameSite=Strict`
  this closes cross-site requests without a second secret to store.
- `POST /api/v1/auth/session` answers a reloaded page with the session behind its cookie, including
  the bearer token, because the page still needs it for the desktop bridge and the WebSocket. A script
  running on our own origin could ask for it too, as it could already read the in-memory token, so the
  cookie protects the credential at rest and across reloads, not against script injection.
- Sign-in routes set the cookie, `POST /auth/logout` clears it once the session has really ended and
  also ends the session the cookie holds. The desktop app and API clients keep using `Authorization`
  and never see a cookie. Answers that carry a session are `Cache-Control: no-store`.
- Over HTTPS the cookie is `__Host-kepler_session`, which a browser refuses to accept with a `Domain`
  or from a plain-HTTP page. Two cookies of the name, as a sibling site could plant, mean no session.
  Cookies are not isolated by port: on a shared host, give Kepler its own host name.
- Every OIDC sign-in (`GET /auth/oidc/login/{provider}` and `GET /auth/oidc/start/{provider}`) sets a
  short `HttpOnly` `kepler_oidc` nonce cookie (`SameSite=Lax`, because the provider redirects back with a
  navigation; `__Host-` over HTTPS) and stores the same nonce with its state. The callback and the
  exchange both demand the cookie, so a link that carries someone else's code, or a callback that
  someone else started, gets nothing. The exchange then sets the session cookie. Without an HTTPS
  signal from the proxy the plain cookie name is used, which a sibling site could plant: set
  `KEPLER_COOKIE_SECURE=true` in production.
- Failed sign-ins are counted and answered with `429` past a limit, and every sign-in, refused one and
  blocked one is written to the audit chain (`api/sign_in_guard.rs`). Counts live in memory.
- Still open: cookie auth for live events.
