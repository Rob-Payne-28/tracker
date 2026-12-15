import path from 'node:path';
import { parseCidr } from './lib/net.js';

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

/** Single sign-on through a reverse proxy (Traefik forwardAuth + Authelia/Authentik/oauth2-proxy). */
export interface AuthProxyConfig {
  enabled: boolean;
  /** CIDRs/addresses of the proxy. Identity headers from any other peer are ignored. */
  trustedProxies: string[];
  userHeader: string;
  emailHeader: string;
  nameHeader: string;
  groupsHeader: string;
  groupsSeparator: string;
  /** Create accounts for unknown users on first sign-in. */
  autoCreate: boolean;
  /** Members of any of these groups are administrators (synced on every request). Empty = not managed. */
  adminGroups: string[];
  /** Where "Sign out" sends the browser (the identity provider's logout endpoint). */
  logoutUrl: string | null;
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  databaseFile: string;
  baseUrl: string;
  /** Whether anyone may create an account. The first account is always allowed and becomes admin. */
  allowSignup: boolean;
  maxUploadBytes: number;
  sessionDays: number;
  smtpUrl: string | null;
  mailFrom: string;
  webDist: string | null;
  logLevel: string;
  trustProxy: boolean;
  /** Allow webhooks to private/loopback/link-local addresses (SSRF risk; off by default). */
  webhookAllowPrivate: boolean;
  /** Maximum concurrent realtime streams per user. */
  maxStreamsPerUser: number;
  /** Maximum uploads per user not yet attached to a comment (they expire after 24h). */
  maxPendingUploads: number;
  /** Allow email/password sign-in, sign-up and password reset. Turn off for SSO-only deployments. */
  localLogin: boolean;
  authProxy: AuthProxyConfig;
  /** Directory holding the imported learning catalog (catalog.json + assets/). */
  learningDir: string | null;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = process.env;
  const dataDir = overrides.dataDir ?? path.resolve(env.DATA_DIR ?? './data');
  const port = Number(env.PORT ?? 3000);
  const cfg: Config = {
    port,
    host: env.HOST ?? '0.0.0.0',
    dataDir,
    databaseFile: env.DATABASE_FILE ?? path.join(dataDir, 'tracker.db'),
    baseUrl: (env.BASE_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
    allowSignup: bool(env.ALLOW_SIGNUP, true),
    maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 50) * 1024 * 1024,
    sessionDays: Number(env.SESSION_DAYS ?? 30),
    smtpUrl: env.SMTP_URL || null,
    mailFrom: env.MAIL_FROM ?? 'Tracker <tracker@localhost>',
    webDist: env.WEB_DIST ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../web/dist'),
    logLevel: env.LOG_LEVEL ?? 'info',
    trustProxy: bool(env.TRUST_PROXY, false),
    webhookAllowPrivate: bool(env.WEBHOOK_ALLOW_PRIVATE, false),
    maxStreamsPerUser: Number(env.MAX_STREAMS_PER_USER ?? 20),
    maxPendingUploads: Number(env.MAX_PENDING_UPLOADS ?? 50),
    localLogin: bool(env.AUTH_LOCAL_LOGIN, true),
    learningDir: env.LEARNING_DIR ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../learning'),
    ...overrides,
    authProxy: {
      enabled: bool(env.AUTH_PROXY_ENABLED, false),
      trustedProxies: list(env.AUTH_PROXY_TRUSTED_PROXIES),
      userHeader: (env.AUTH_PROXY_USER_HEADER ?? 'Remote-User').toLowerCase(),
      emailHeader: (env.AUTH_PROXY_EMAIL_HEADER ?? 'Remote-Email').toLowerCase(),
      nameHeader: (env.AUTH_PROXY_NAME_HEADER ?? 'Remote-Name').toLowerCase(),
      groupsHeader: (env.AUTH_PROXY_GROUPS_HEADER ?? 'Remote-Groups').toLowerCase(),
      groupsSeparator: env.AUTH_PROXY_GROUPS_SEPARATOR ?? ',',
      autoCreate: bool(env.AUTH_PROXY_AUTO_CREATE, true),
      adminGroups: list(env.AUTH_PROXY_ADMIN_GROUPS),
      logoutUrl: env.AUTH_PROXY_LOGOUT_URL || null,
      ...overrides.authProxy,
    },
  };
  validateConfig(cfg);
  return cfg;
}

/** Fail fast on misconfiguration instead of misbehaving later. */
export function validateConfig(cfg: Config) {
  const problems: string[] = [];
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) problems.push(`PORT must be 0-65535 (got ${cfg.port})`);
  try {
    const u = new URL(cfg.baseUrl);
    if (!['http:', 'https:'].includes(u.protocol)) problems.push('BASE_URL must be an http(s) URL');
  } catch {
    problems.push(`BASE_URL is not a valid URL (got "${cfg.baseUrl}")`);
  }
  if (!(cfg.maxUploadBytes > 0)) problems.push('MAX_UPLOAD_MB must be a positive number');
  if (!(cfg.sessionDays > 0)) problems.push('SESSION_DAYS must be a positive number');
  if (!(cfg.maxPendingUploads > 0)) problems.push('MAX_PENDING_UPLOADS must be a positive number');
  if (!(cfg.maxStreamsPerUser > 0)) problems.push('MAX_STREAMS_PER_USER must be a positive number');
  const ap = cfg.authProxy;
  if (ap.enabled) {
    if (!ap.trustedProxies.length) {
      problems.push('AUTH_PROXY_TRUSTED_PROXIES must list the reverse proxy address(es) when AUTH_PROXY_ENABLED=true, e.g. 172.18.0.0/16');
    }
    for (const c of ap.trustedProxies) if (!parseCidr(c)) problems.push(`AUTH_PROXY_TRUSTED_PROXIES entry "${c}" is not an IP address or CIDR`);
    if (ap.logoutUrl && !/^https?:\/\//.test(ap.logoutUrl)) problems.push('AUTH_PROXY_LOGOUT_URL must be an http(s) URL');
  }
  if (!cfg.localLogin && !ap.enabled) problems.push('AUTH_LOCAL_LOGIN=false requires AUTH_PROXY_ENABLED=true, otherwise nobody could sign in');
  if (problems.length) throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
}
