// Every address must refuse a visitor without a login. No database or network needed.
// Run: npx tsx tests/sanity/check_login.ts
import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

Object.assign(process.env, {
  NODE_ENV: 'test', VERCEL: '', DATABASE_URL: 'postgresql://x:x@127.0.0.1:9/none', SARVAM_API_KEY: '',
  APP_PASSWORD: 'correct horse battery', SARVAM_WEBHOOK_SECRET: 'sarvam-s', CRON_SECRET: 'cron-s', INTEGRATION_API_KEY: 'fluid-s',
});

async function main() {
  const { default: app } = await import('../../backend/src/index');
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  const status = async (...args: Parameters<typeof call>) => (await call(...args)).status;

  // 1. Walk every registered route
  const routes: [string, string][] = [];
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const p of [layer.route.path].flat()) for (const m of Object.keys(layer.route.methods)) routes.push([m.toUpperCase(), prefix + p]);
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, prefix + layer.regexp.source.replace('^', '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/'));
      }
    }
  };
  walk((app as any)._router.stack, '');
  const open = ['GET /api', 'GET /api/health', 'POST /api/auth/login', 'POST /api/auth/logout'];
  assert.ok(routes.length > 60, `only found ${routes.length} routes`);
  for (const [method, path] of routes) {
    if (open.includes(`${method} ${path}`)) continue;
    const real = path.replace(/:\w+/g, 'x');
    for (const p of [real, real + '/', real.toUpperCase().replace('/API', '/api'), real.replace('/api', '')]) {
      if (p) assert.equal(await status(method, p), 401, `${method} ${p} should need a login`);
    }
  }

  // 2. Logging in
  assert.equal(await status('POST', '/api/auth/login', {}, { password: 'wrong' }), 401);
  assert.equal(await status('POST', '/api/auth/login', {}, { password: { a: 1 } }), 401);
  const login = await call('POST', '/api/auth/login', {}, { password: 'correct horse battery' });
  const cookie = login.headers.get('set-cookie')!;
  assert.ok(login.status === 200 && /HttpOnly/i.test(cookie) && /SameSite=Strict/i.test(cookie));
  const session = cookie.split(';')[0];
  assert.equal(await status('GET', '/api/auth/me', { Cookie: session }), 200);
  assert.equal(await status('GET', '/api/auth/me', { Cookie: session + 'x' }), 401, 'altered cookie');
  const later = session.replace(/=\d+/, `=${Date.now() + 9e9}`);
  assert.equal(await status('GET', '/api/auth/me', { Cookie: later }), 401, 'expiry pushed back');

  // 3. Each system's secret opens its own addresses only
  const tick = '/api/campaigns/scheduler/tick', sarvam = '/api/webhooks/sarvam-call-end', leads = '/api/integrations/ats/leads';
  assert.equal(await status('POST', sarvam, { 'x-webhook-secret': 'sarvam-s' }), 400, 'let in, then refused for the empty message');
  assert.equal(await status('POST', sarvam + '?secret=sarvam-s'), 400);
  assert.equal(await status('POST', leads, { 'x-api-key': 'fluid-s' }), 400);
  assert.notEqual(await status('GET', '/api/calls/x/audio', { 'x-api-key': 'fluid-s' }), 401);
  assert.notEqual(await status('POST', tick + '?dryRun=true', { Authorization: 'Bearer cron-s' }), 401);
  assert.equal(await status('POST', tick, { Referer: base + '/' }), 401, 'faked Referer');
  assert.equal(await status('POST', tick, { 'x-api-key': 'fluid-s' }), 401, "another system's secret");
  assert.equal(await status('GET', '/api/calls', { 'x-api-key': 'fluid-s' }), 401, 'call list with the FluidJobs key');
  assert.equal(await status('GET', '/api/leads', { Authorization: 'Bearer cron-s' }), 401);

  // 4. Settings that are missing let nobody in
  process.env.SARVAM_WEBHOOK_SECRET = '';
  assert.equal(await status('POST', sarvam), 401);
  assert.equal(await status('POST', sarvam + '?secret='), 401);
  process.env.APP_PASSWORD = 'a different password';
  assert.equal(await status('GET', '/api/auth/me', { Cookie: session }), 401, 'changing the password logs everyone out');
  process.env.APP_PASSWORD = '';
  assert.equal(await status('POST', '/api/auth/login', {}, { password: '' }), 503);
  assert.equal(await status('GET', '/api/auth/me', { Cookie: session }), 401);

  console.log(`login checks passed (${routes.length} addresses)`);
  process.exit(0);
}
main().catch(err => { console.error('FAILED:', err.message); process.exit(1); });
