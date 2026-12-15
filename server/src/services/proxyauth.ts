/**
 * Single sign-on through a reverse proxy.
 *
 * With Traefik's forwardAuth middleware in front of Tracker, an identity provider (Authelia,
 * Authentik, oauth2-proxy, …) authenticates the browser and Traefik forwards identity headers such as
 * Remote-User / Remote-Email / Remote-Name / Remote-Groups. Those headers are only believed when the
 * TCP peer is one of AUTH_PROXY_TRUSTED_PROXIES; anyone reaching Tracker directly cannot forge them.
 */
import type { FastifyRequest } from 'fastify';
import type { Ctx } from './context.js';
import type { User } from './people.js';
import { uniqueUsername } from './people.js';
import { ApiError } from '../lib/errors.js';
import { ipInCidrs, parseCidr, type Cidr } from '../lib/net.js';
import { initialsFor, randomToken, usernameFrom } from '../lib/auth.js';
import { now } from '../db/index.js';

export interface ProxyIdentity {
  externalId: string;
  email: string | null;
  name: string | null;
  groups: string[];
}

const cidrCache = new WeakMap<string[], Cidr[]>();
function cidrs(list: string[]): Cidr[] {
  let c = cidrCache.get(list);
  if (!c) {
    c = list.map((s) => parseCidr(s)).filter((x): x is Cidr => !!x);
    cidrCache.set(list, c);
  }
  return c;
}

const header = (req: FastifyRequest, name: string): string | null => {
  const v = req.headers[name];
  const s = (Array.isArray(v) ? v[0] : v)?.trim();
  return s ? s : null;
};

/** Identity asserted by a trusted proxy, or null (disabled, untrusted peer, or no identity header). */
export function proxyIdentity(ctx: Ctx, req: FastifyRequest): ProxyIdentity | null {
  const cfg = ctx.config.authProxy;
  if (!cfg.enabled) return null;
  // The direct TCP peer — deliberately not req.ip, which X-Forwarded-For can influence.
  if (!ipInCidrs(req.socket.remoteAddress, cidrs(cfg.trustedProxies))) return null;
  const externalId = header(req, cfg.userHeader);
  if (!externalId) return null;
  const email = header(req, cfg.emailHeader)?.toLowerCase() ?? null;
  const groups = (header(req, cfg.groupsHeader) ?? '')
    .split(cfg.groupsSeparator)
    .map((g) => g.trim())
    .filter(Boolean);
  return { externalId: externalId.slice(0, 255), email: email && /^[^@\s]+@[^@\s]+$/.test(email) ? email : null, name: header(req, cfg.nameHeader), groups };
}

/** Find, link or create the account for a proxy identity, keeping profile and admin rights in sync. */
export function resolveProxyUser(ctx: Ctx, id: ProxyIdentity): User {
  const db = ctx.db;
  const cfg = ctx.config.authProxy;
  return ctx.tx(() => {
    let user = db.get<User>('SELECT * FROM users WHERE external_id = ?', [id.externalId]);
    if (!user && id.email) {
      // Link an existing local account (e.g. created before SSO was introduced) by email.
      user = db.get<User>('SELECT * FROM users WHERE email = ? AND external_id IS NULL', [id.email]);
      if (user) db.run('UPDATE users SET external_id = ? WHERE id = ?', [id.externalId, user.id]);
    }
    if (!user) {
      if (!cfg.autoCreate) {
        throw new ApiError(403, 'account_not_provisioned', `No Tracker account exists for "${id.externalId}".`, 'Ask an administrator to create your account.');
      }
      const name = id.name ?? id.externalId;
      const email = id.email ?? `${usernameFrom(id.externalId) || 'user'}.${randomToken(4)}@sso.invalid`;
      if (db.get('SELECT 1 FROM users WHERE email = ?', [email])) {
        throw new ApiError(409, 'conflict', `The email ${email} belongs to another account that is linked to a different identity.`);
      }
      const ts = now();
      const first = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n === 0;
      const uid = db.insert('users', {
        email,
        name,
        initials: initialsFor(name),
        username: uniqueUsername(ctx, usernameFrom(id.externalId.replace(/@.*/, '')) || 'user'),
        password_hash: null,
        api_token: randomToken(20),
        is_admin: first ? 1 : 0,
        external_id: id.externalId,
        created_at: ts,
        updated_at: ts,
      });
      user = db.get<User>('SELECT * FROM users WHERE id = ?', [uid])!;
    }
    if (!user.is_active) throw new ApiError(403, 'account_deactivated', 'Your Tracker account has been deactivated.');

    // Keep the profile in step with the identity provider.
    const upd: Record<string, unknown> = {};
    if (id.name && id.name !== user.name) {
      upd.name = id.name;
      upd.initials = initialsFor(id.name);
    }
    if (id.email && id.email !== user.email && !db.get('SELECT 1 FROM users WHERE email = ? AND id != ?', [id.email, user.id])) upd.email = id.email;
    if (cfg.adminGroups.length) {
      const admin = id.groups.some((g) => cfg.adminGroups.includes(g)) ? 1 : 0;
      if (admin !== user.is_admin) upd.is_admin = admin;
    }
    if (Object.keys(upd).length) {
      db.update('users', user.id, { ...(upd as any), updated_at: now() });
      user = db.get<User>('SELECT * FROM users WHERE id = ?', [user.id])!;
    }
    return user;
  });
}
