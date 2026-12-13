# Traefik and single sign-on

Tracker works with Traefik in two ways:

1. **Sign in through your identity provider:** Traefik's `forwardAuth` middleware sends each request to Authelia, Authentik, oauth2-proxy or similar. Traefik then passes the signed-in user's identity to Tracker in request headers.
2. **Protect other services with a Tracker sign-in:** point a `forwardAuth` middleware at Tracker's `/api/v1/auth/verify`.

The two can be used separately or together.

## 1. Single sign-on through a forward-auth provider

```
browser ──▶ Traefik ──forwardAuth──▶ Authelia / Authentik / oauth2-proxy
                │   ◀── 200 + Remote-User, Remote-Email, Remote-Name, Remote-Groups
                └──▶ Tracker (trusts those headers only from Traefik's address)
```

### Tracker settings

| Variable | Default | Description |
|---|---|---|
| `AUTH_PROXY_ENABLED` | `false` | Turn on header-based sign-on |
| `AUTH_PROXY_TRUSTED_PROXIES` | *(required)* | Comma-separated IPs or CIDRs of the proxy, e.g. `172.18.0.0/16`. Identity headers from any other address are ignored |
| `AUTH_PROXY_USER_HEADER` | `Remote-User` | Stable user identifier (stored as the account's external ID) |
| `AUTH_PROXY_EMAIL_HEADER` | `Remote-Email` | Email address. Also used to link a provider identity to an existing local account |
| `AUTH_PROXY_NAME_HEADER` | `Remote-Name` | Display name |
| `AUTH_PROXY_GROUPS_HEADER` | `Remote-Groups` | Group list |
| `AUTH_PROXY_GROUPS_SEPARATOR` | `,` | Separator used in the groups header |
| `AUTH_PROXY_ADMIN_GROUPS` | *(empty)* | Members of any of these groups are Tracker administrators; others are not. Admin rights are re-checked on every request. Leave empty to manage admins inside Tracker |
| `AUTH_PROXY_AUTO_CREATE` | `true` | Create an account the first time someone signs in. When `false`, an administrator must create accounts first, and Tracker links them by email |
| `AUTH_PROXY_LOGOUT_URL` | *(empty)* | "Sign out" sends the browser here, e.g. `https://auth.example.com/logout` |
| `AUTH_LOCAL_LOGIN` | `true` | Set to `false` for single sign-on only. Password sign-in, sign-up, password reset and invitation acceptance are disabled. API tokens keep working |

How Tracker handles identities:

- **Matching:** a user is matched by the external ID in `Remote-User`. The first time Tracker sees an ID, it links to an existing account with the same email if there is one, otherwise it creates a new account if auto-creation is on.
- **Profile sync:** the account's name and email follow the identity provider on every request.
- **CSRF protection:** browser requests that change data must come from Tracker's own origin, the same as with password sign-in. API clients that use tokens are unaffected.

### Find Traefik's address

Tracker trusts identity headers only from `AUTH_PROXY_TRUSTED_PROXIES`, so set it to the address Traefik connects from:

- **Docker:** the subnet of the network Tracker and Traefik share, from `docker network inspect <network>`. Pin a subnet in Compose, as in the example below, so it doesn't change.
- **Same host:** `127.0.0.1` (and `::1`).
- **Proxmox / LXC:** the Traefik host's IP address.

Never set it to `0.0.0.0/0`: anyone who can reach Tracker directly could then sign in as anyone.

### Example: Docker Compose with Authelia

```yaml
networks:
  edge:
    ipam:
      config:
        - subnet: 172.30.0.0/24

services:
  traefik:
    image: traefik:v3
    command:
      - --providers.docker=true
      - --providers.docker.exposedbydefault=false
      - --entrypoints.websecure.address=:443
    ports: ["443:443"]
    volumes: ["/var/run/docker.sock:/var/run/docker.sock:ro"]
    networks: [edge]

  authelia:
    image: authelia/authelia
    # … your Authelia configuration (users, session domain, access_control) …
    networks: [edge]
    labels:
      - traefik.enable=true
      - traefik.http.routers.authelia.rule=Host(`auth.example.com`)
      - traefik.http.routers.authelia.entrypoints=websecure
      - traefik.http.routers.authelia.tls=true
      # Remove any identity headers a client sent itself, then ask Authelia.
      - traefik.http.middlewares.strip-identity.headers.customrequestheaders.Remote-User=
      - traefik.http.middlewares.strip-identity.headers.customrequestheaders.Remote-Email=
      - traefik.http.middlewares.strip-identity.headers.customrequestheaders.Remote-Name=
      - traefik.http.middlewares.strip-identity.headers.customrequestheaders.Remote-Groups=
      - traefik.http.middlewares.authelia.forwardauth.address=http://authelia:9091/api/authz/forward-auth
      - traefik.http.middlewares.authelia.forwardauth.trustForwardHeader=true
      - traefik.http.middlewares.authelia.forwardauth.authResponseHeaders=Remote-User,Remote-Email,Remote-Name,Remote-Groups

  tracker:
    image: tracker:latest
    environment:
      BASE_URL: https://tracker.example.com
      TRUST_PROXY: "true"
      AUTH_PROXY_ENABLED: "true"
      AUTH_PROXY_TRUSTED_PROXIES: 172.30.0.0/24
      AUTH_PROXY_ADMIN_GROUPS: tracker-admins
      AUTH_PROXY_LOGOUT_URL: https://auth.example.com/logout
      AUTH_LOCAL_LOGIN: "false"
    volumes: ["tracker-data:/data"]
    networks: [edge]
    labels:
      - traefik.enable=true
      - traefik.http.routers.tracker.rule=Host(`tracker.example.com`)
      - traefik.http.routers.tracker.entrypoints=websecure
      - traefik.http.routers.tracker.tls=true
      - traefik.http.routers.tracker.middlewares=strip-identity@docker,authelia@docker
      # Webhooks from GitHub/GitLab and API clients authenticate with Tracker API tokens, not SSO:
      - traefik.http.routers.tracker-api.rule=Host(`tracker.example.com`) && (PathPrefix(`/api/v1/integrations`) || PathPrefix(`/api/v1/source_commits`))
      - traefik.http.routers.tracker-api.entrypoints=websecure
      - traefik.http.routers.tracker-api.tls=true
      - traefik.http.routers.tracker-api.middlewares=strip-identity@docker
      - traefik.http.routers.tracker-api.priority=100

volumes:
  tracker-data:
```

### Other identity providers

| Provider | Header settings |
|---|---|
| **Authelia** | Defaults (`Remote-User`, `Remote-Email`, `Remote-Name`, `Remote-Groups`) |
| **Authentik** (proxy outpost) | `AUTH_PROXY_USER_HEADER=X-authentik-username`, `…EMAIL_HEADER=X-authentik-email`, `…NAME_HEADER=X-authentik-name`, `…GROUPS_HEADER=X-authentik-groups`, `AUTH_PROXY_GROUPS_SEPARATOR=\|` |
| **oauth2-proxy** (`--set-xauthrequest`) | `AUTH_PROXY_USER_HEADER=X-Auth-Request-User`, `…EMAIL_HEADER=X-Auth-Request-Email`, `…GROUPS_HEADER=X-Auth-Request-Groups`, `…NAME_HEADER=X-Auth-Request-Preferred-Username` |

In each case, list the same headers in Traefik's `authResponseHeaders`, and strip them first as shown above.

### API clients and integrations behind SSO

Requests carrying an `X-TrackerToken` or `Authorization: Bearer` API token are always authenticated by that token. If every route goes through the forward-auth middleware, though, your identity provider will challenge non-browser clients first. Route the API paths those clients use (`/api/v1/integrations/…`, `/api/v1/source_commits`, or all of `/api/v1` for scripts) through a router without the forward-auth middleware, as in the example.

## 2. Protecting other services with a Tracker sign-in

`GET /api/v1/auth/verify` returns:

- **200** when the request has a valid Tracker session cookie or API token, with identity headers `X-Tracker-User`, `X-Tracker-Email`, `X-Tracker-Name` (URL-encoded) and `X-Tracker-Admin`.
- **401** when it doesn't.
- **403** when `?admin=true` is set and the user is not an administrator.

```yaml
labels:
  - traefik.http.middlewares.tracker-auth.forwardauth.address=http://tracker:3000/api/v1/auth/verify
  - traefik.http.middlewares.tracker-auth.forwardauth.authResponseHeaders=X-Tracker-User,X-Tracker-Email,X-Tracker-Admin
  # admin-only service:
  - traefik.http.middlewares.tracker-admin.forwardauth.address=http://tracker:3000/api/v1/auth/verify?admin=true
```

The session cookie is scoped to Tracker's host, so this works for services under the same host, such as path-based routes on `tracker.example.com`. For services on other hostnames, use an identity provider (option 1) instead.
