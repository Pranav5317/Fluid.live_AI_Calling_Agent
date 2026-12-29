import crypto from 'crypto';
import { promisify } from 'util';
import { Router, Request, Response, NextFunction } from 'express';

// Every address needs the team login, except the few below. A new route is protected by default.
// The team shares one password (APP_PASSWORD). Changing it logs everyone out.
// ponytail: one shared password, add per-person accounts when you need to know who did what

const COOKIE = 'fluid_session';
const SESSION_SECONDS = 12 * 60 * 60;
const MIN_PASSWORD = 12;
const scrypt = promisify(crypto.scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;
const deriveKey = (password: string) => scrypt(password, 'fluid-live-agent-login', 32);

let cached: { password: string; key: Buffer } | null = null;
async function sessionKey(): Promise<Buffer | null> {
  const password = process.env.APP_PASSWORD || '';
  if (password.length < MIN_PASSWORD) return null; // not set up: nobody gets in
  if (cached?.password !== password) cached = { password, key: await deriveKey(password) };
  return cached.key;
}

const sign = (expires: number, key: Buffer) => `${expires}.${crypto.createHmac('sha256', key).update(String(expires)).digest('base64url')}`;

const same = (a: string, b: string) => {
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
};

async function isLoggedIn(req: Request): Promise<boolean> {
  const token = req.headers.cookie?.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`))?.[1];
  const key = await sessionKey();
  if (!token || !key) return false;
  const expires = Number(token.split('.')[0]);
  return expires > Date.now() && same(token, sign(expires, key));
}

// Other systems can't type a password, so each has its own secret for its own addresses.
// A secret that isn't set lets nobody in.
const MACHINES: { method: RegExp; path: RegExp; secret: string; headers: string[]; inUrl?: boolean }[] = [
  { method: /^POST$/, path: /^\/api\/webhooks\/sarvam(-call-end)?$/, secret: 'SARVAM_WEBHOOK_SECRET', headers: ['x-webhook-secret', 'x-sarvam-secret'], inUrl: true },
  { method: /^(GET|POST)$/, path: /^\/api\/campaigns\/scheduler\/tick$/, secret: 'CRON_SECRET', headers: ['x-cron-secret'], inUrl: true },
  { method: /^POST$/, path: /^\/api\/integrations\/(ats\/leads|callback-slot|calendar\/book)$/, secret: 'INTEGRATION_API_KEY', headers: ['x-api-key'] },
  { method: /^GET$/, path: /^\/api\/calls\/[^/]+\/audio$/, secret: 'INTEGRATION_API_KEY', headers: ['x-api-key'] },
];

function isKnownMachine(req: Request, path: string): boolean {
  const rule = MACHINES.find(m => m.method.test(req.method) && m.path.test(path));
  const expected = rule && process.env[rule.secret];
  if (!rule || !expected) return false;
  const given = [
    ...rule.headers.map(h => req.headers[h]),
    req.headers.authorization?.replace(/^Bearer\s+/i, ''),
    rule.inUrl ? req.query.secret : undefined,
  ];
  return given.some(g => typeof g === 'string' && same(g, expected));
}

const PUBLIC = ['/api', '/api/health', '/api/auth/login', '/api/auth/logout'];

const refuse = (res: Response, status: number, error: string) =>
  res.status(status).json({ success: false, error, timestamp: new Date().toISOString() });

export async function requireLogin(req: Request, res: Response, next: NextFunction) {
  try {
    const path = req.path.replace(/\/+$/, '');
    if (PUBLIC.includes(path) || isKnownMachine(req, path) || (await isLoggedIn(req))) return next();
    return refuse(res, 401, 'Please log in.');
  } catch (err) {
    return next(err);
  }
}

export const authRoutes = Router();

const cookieOptions = { httpOnly: true, sameSite: 'strict' as const, secure: Boolean(process.env.VERCEL), path: '/' };

authRoutes.post('/login', async (req, res) => {
  const key = await sessionKey();
  if (!key) return refuse(res, 503, `Login is not set up. Set APP_PASSWORD (at least ${MIN_PASSWORD} characters) on the server.`);
  const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
  if (!crypto.timingSafeEqual(await deriveKey(password), key)) {
    // ponytail: a short wait plus a long password. Add a proper attempt limit if this gets targeted.
    await new Promise(r => setTimeout(r, 700));
    return refuse(res, 401, 'Wrong password.');
  }
  res.cookie(COOKIE, sign(Date.now() + SESSION_SECONDS * 1000, key), { ...cookieOptions, maxAge: SESSION_SECONDS * 1000 });
  res.json({ success: true, data: { loggedIn: true } });
});

authRoutes.post('/logout', (_req, res) => {
  res.clearCookie(COOKIE, cookieOptions);
  res.json({ success: true, data: { loggedIn: false } });
});

// Only reached by someone who is logged in
authRoutes.get('/me', (_req, res) => {
  res.json({ success: true, data: { loggedIn: true } });
});
