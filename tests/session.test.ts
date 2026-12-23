import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Predicate } from 'effect';
import { chromium } from 'patchright';
import { Galleton } from 'galleton';
import release from '../src/galleton.json' with { type: 'json' };
import { semrushProvider } from '../src/session-layer.js';

const exec = promisify(execFile);
let home: string;
let env: NodeJS.ProcessEnv;
let shared: string;
let old: string;
const galleton = (directory: string, ...args: string[]) => exec(join(directory, 'bin', 'galleton'), [...args, '--dir', directory]);
const cli = async (...args: string[]) => {
  const { stdout, stderr } = await exec(process.execPath, ['dist/cli.js', ...args, '--json'], { env });
  return { result: JSON.parse(stdout), stderr };
};

// Every test is a new user: nothing here may reach the login of whoever runs the suite.
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'semrush-cli-session-'));
  env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config') };
  shared = process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'galleton') : join(home, '.config', 'galleton');
  old = join(home, '.local', 'share', 'semrush-cli', 'galleton');
});
afterEach(async () => {
  for (const directory of [shared, old]) if (existsSync(join(directory, 'endpoint.json'))) await galleton(directory, 'shutdown');
  await rm(home, { recursive: true, force: true });
});

test('reading or forgetting a login that never existed downloads nothing', async () => {
  for (const command of ['status', 'logout']) {
    await expect(cli('auth', command)).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('Not signed in to Semrush') });
  }
  expect(existsSync(shared)).toBe(false);
});

test('auth login sets up session storage, saves the login and logout removes only that', async () => {
  const [key, certificate] = [join(home, 'key.pem'), join(home, 'certificate.pem')];
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=www.semrush.com', '-keyout', key, '-out', certificate]);
  const fixture = createServer({ key: await readFile(key), cert: await readFile(certificate) }, (request, response) => {
    if (request.url === '/login/') { response.writeHead(302, { Location: '/home/', 'Set-Cookie': 'session=authorized; Path=/; Secure; HttpOnly' }).end(); return; }
    const signedIn = request.headers.cookie?.includes('session=authorized');
    response.setHeader('Content-Type', 'text/html');
    response.end(request.url?.startsWith('/analytics/overview/') && signedIn ? '<script>window.sm2.user={"api_key":"fixture-secret","id":123}</script>' : 'fixture');
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  try {
    const address = fixture.address();
    if (!address || Predicate.isString(address)) throw new Error('No fixture address');
    // The real CLI signs in at www.semrush.com. This browser resolves every host to the
    // fixture, so the test cannot contact Semrush, and it needs no display.
    const browser = join(home, 'browser');
    await writeFile(browser, `#!/bin/sh\nexec '${chromium.executablePath()}' --headless=new --ignore-certificate-errors '--host-resolver-rules=MAP * 127.0.0.1:${address.port}' "$@"\n`);
    await chmod(browser, 0o755);
    env.SEMRUSH_BROWSER_EXECUTABLE = browser;
    // This earlier login cannot move. The new sign-in replaces it.
    await saveOldLogin(['https://www.semrush.com', 'https://other.example']);
    expect((await cli('auth', 'login')).result).toEqual({ logged_in: true, source: 'galleton', session: 'semrush-cli' });
    expect(existsSync(old)).toBe(false);
    expect((await cli('auth', 'status')).result).toMatchObject({ logged_in: true, provider: 'semrush', cookie_count: 1 });
    const sdk = await Galleton.open({ release, dir: shared });
    expect((await sdk.headers('semrush-cli', 'https://www.semrush.com/')).Cookie).toBe('session=authorized');
    await sdk.register({ name: 'other', kind: 'static', origins: ['https://other.example'] });
    await sdk.connect('other', { provider: 'other', cookie_origin: 'https://other.example', cookie_header: 'session=other' });
    expect((await cli('auth', 'logout')).result).toEqual({ logged_in: false, forgotten: true });
    expect((await sdk.list()).map(session => session.id)).toEqual(['other']);
  } finally { fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); }
}, 60000);

async function saveOldLogin(origins: string[], ids = ['semrush-cli']) {
  await mkdir(old, { recursive: true, mode: 0o700 });
  const sdk = await Galleton.open({ release, dir: old, providers: [{ ...semrushProvider, origins }] });
  for (const id of ids) await sdk.connect(id, { provider: 'semrush', cookie_origin: 'https://www.semrush.com', cookie_header: 'session=earlier' });
  await galleton(old, 'shutdown');
}

test('the login of an earlier version moves to shared storage once', async () => {
  await saveOldLogin(['https://www.semrush.com']);
  const first = await cli('auth', 'status');
  expect(first).toMatchObject({ result: { logged_in: true, id: 'semrush-cli' }, stderr: '' });
  expect(existsSync(old)).toBe(false);
  expect((await cli('auth', 'status')).result).toMatchObject({ logged_in: true });
}, 60000);

test('an earlier login that cannot move stays where it was and is reported', async () => {
  await saveOldLogin(['https://www.semrush.com', 'https://other.example']);
  await expect(cli('auth', 'status')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('was not moved (semrush-cli: provider_differs)') });
  expect(existsSync(join(old, 'master.key'))).toBe(true);
}, 60000);

test('logout also deletes an earlier login whose ID is taken, and it does not come back', async () => {
  await saveOldLogin(['https://www.semrush.com'], ['semrush-cli', 'second']);
  const sdk = await Galleton.open({ release, dir: shared, providers: [semrushProvider] });
  await sdk.connect('semrush-cli', { provider: 'semrush', cookie_origin: 'https://www.semrush.com', cookie_header: 'session=newer' });
  const logout = await cli('auth', 'logout');
  expect(logout).toMatchObject({ result: { logged_in: false, forgotten: true }, stderr: expect.stringContaining('semrush-cli: id_in_use') });
  expect(existsSync(old)).toBe(false);
  await expect(cli('auth', 'status')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Not signed in to Semrush') });
  // The session of another SEMRUSH_SESSION name moved and stays.
  expect((await sdk.list()).map(session => session.id)).toEqual(['second']);
}, 60000);

test('logout deletes only its own session from an earlier version that cannot move', async () => {
  await saveOldLogin(['https://www.semrush.com', 'https://other.example'], ['semrush-cli', 'second']);
  expect((await cli('auth', 'logout')).result).toEqual({ logged_in: false, forgotten: true });
  await expect(cli('auth', 'status')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('was not moved (second: provider_differs)') });
  await expect(cli('auth', 'logout')).rejects.toMatchObject({ code: 1, stdout: '' });
}, 60000);
