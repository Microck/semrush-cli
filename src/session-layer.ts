import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Config, Effect, Layer, Option } from 'effect';
import { defaultDir, Galleton, GalletonError, type Credentials, type ProviderConfig } from 'galleton';
import release from './galleton.json' with { type: 'json' };
import { SessionError } from './errors.js';
import { Sessions } from './session-service.js';

export const origin = 'https://www.semrush.com';
type SessionProvider = ProviderConfig & { origins: [string] };
/** Semrush has no known renewal request, so Galleton only stores this login. */
export const semrushProvider: SessionProvider = { name: 'semrush', kind: 'static', origins: [origin] };

/** Raw SDK errors stop here; daemon and upstream payloads never reach diagnostics. */
const sdkError = (cause: unknown): SessionError => {
  if (!(cause instanceof GalletonError)) return new SessionError({ message: 'Session storage failed. Run semrush doctor and check local configuration.' });
  if (cause.code === 'not_installed') return new SessionError({ message: 'Not signed in to Semrush. Run semrush setup, then semrush auth login.', code: cause.code });
  if (cause.code === 'not_found') return new SessionError({ message: 'Not signed in to Semrush. Run semrush auth login or semrush auth import --cdp-url URL.', code: cause.code });
  // The SDK writes this message itself; it says whether the network or the checksum failed.
  if (cause.code === 'download_failed') return new SessionError({ message: `${cause.message} Check your connection to github.com and retry.`, code: cause.code });
  return new SessionError({ message: `Session storage failed (${cause.code}). Retry the command. If it still fails, sign in again with semrush auth login.`, code: cause.code });
};

/** State directory of the daemon that versions up to 1.0.1 ran for themselves. */
const oldDirectory = join(homedir(), '.local', 'share', 'semrush-cli', 'galleton');

/** Moves the login saved by versions up to 1.0.1 into the shared Galleton, so nobody
 *  signs in again. Remove this function, forgetOldLogin and oldDirectory once users of
 *  those versions have upgraded. A failure keeps the old directory and only affects the old login. */
async function moveOldLogin(galleton: Galleton): Promise<void> {
  let problem: string;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        const { kept } = await galleton.adopt(oldDirectory);
        if (!kept.length) { await rm(oldDirectory, { recursive: true, force: true, maxRetries: 5 }); return; }
        problem = kept.map(session => `${session.id}: ${session.reason}`).join(', ');
        break;
      } catch (error) {
        if (!(error instanceof GalletonError) || error.code !== 'vault_in_use' || attempt === 100) throw error;
        // Only the old daemon holds the vault. It releases it shortly after it answers.
        if (attempt === 0) {
          const token = (await readFile(join(oldDirectory, 'api.token'), 'utf8')).trim();
          await fetch('http://127.0.0.1:8771/v1/shutdown', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) }).catch(() => {});
        }
        await delay(100);
      }
    }
  } catch (error) {
    // Another semrush process finished the move first.
    if (!existsSync(oldDirectory)) return;
    problem = error instanceof GalletonError ? error.code : 'local file error';
  }
  process.stderr.write(`semrush: The login of an earlier version was not moved (${problem}). It stays in ${oldDirectory} until you run semrush auth login or semrush auth logout.\n`);
}

/** Deletes one session that could not move. A new sign-in or a logout makes it obsolete, and a
 *  later command would otherwise move it and sign the user in again. Returns whether it existed. */
async function forgetOldLogin(id: string): Promise<boolean> {
  // The file name those versions gave a session. It is deleted directly because the
  // reason for keeping it may be that Galleton cannot open the directory.
  const file = join(oldDirectory, `s-${Buffer.from(id).toString('hex')}.session-v2`);
  if (!existsSync(file)) return false;
  await rm(file, { maxRetries: 5 });
  // Other sessions belong to other SEMRUSH_SESSION names and may still move.
  const names = await readdir(oldDirectory);
  if (!names.some(name => /\.session(-v2)?$/.test(name))) await rm(oldDirectory, { recursive: true, force: true, maxRetries: 5 });
  return true;
}

/** With install false, a missing Galleton means "not signed in" instead of a download. */
export const makeSessionsLayer = (provider: SessionProvider, install = false) => Layer.effect(Sessions, Effect.gen(function* () {
  const credentialOrigin = provider.origins[0];
  const dir = Option.getOrUndefined(yield* Config.option(Config.String('SEMRUSH_GALLETON_DIR')));
  const id = yield* Config.String('SEMRUSH_SESSION').pipe(Config.withDefault('semrush-cli'));
  const sdk = yield* Effect.tryPromise({ try: async () => {
    const program = join(dir ?? defaultDir(), 'bin', process.platform === 'win32' ? 'galleton.exe' : 'galleton');
    const hasOldLogin = !dir && existsSync(oldDirectory);
    if (!install && !hasOldLogin && !existsSync(program)) throw new GalletonError('not_installed', 'Galleton is not installed.');
    const galleton = await Galleton.open({ release, providers: [provider], dir, timeoutMs: 60000 });
    if (hasOldLogin) await moveOldLogin(galleton);
    return galleton;
  }, catch: sdkError });
  const status = Effect.fn('Sessions.status')(() => Effect.tryPromise({ try: () => sdk.status(id), catch: sdkError }));
  return Sessions.of({
    status,
    headers: Effect.fn('Sessions.headers')(() => Effect.tryPromise({ try: () => sdk.headers(id, credentialOrigin + '/'), catch: sdkError })),
    save: Effect.fn('Sessions.save')(function* (credentials: Credentials) {
      // Replacements are explicit and revision-checked; missing profiles are created.
      const previous = yield* status().pipe(Effect.map(value => value.revision), Effect.catchTag('SessionError', error => error.code === 'not_found' ? Effect.succeed(undefined) : Effect.fail(error)));
      const input = { ...credentials };
      if (previous !== undefined) { input.replace = true; input.expected_revision = previous; }
      return yield* Effect.tryPromise({ try: async () => {
        const saved = await sdk.connect(id, input);
        if (!dir) await forgetOldLogin(id);
        return saved;
      }, catch: sdkError });
    }),
    capture: Effect.fn('Sessions.capture')((cookies: string[]) => Effect.tryPromise({ try: async () => { await sdk.capture(id, credentialOrigin + '/', cookies); }, catch: sdkError })),
    forget: Effect.fn('Sessions.forget')(() => Effect.tryPromise({ try: async () => {
      const forgotOld = !dir && await forgetOldLogin(id);
      try { await sdk.forget(id); }
      catch (error) {
        // Only the old login existed, and it is gone now.
        if (!(forgotOld && error instanceof GalletonError && error.code === 'not_found')) throw error;
      }
    }, catch: sdkError })),
  });
}));

export const sessionsLive = makeSessionsLayer(semrushProvider);
/** For setup and sign-in, which prepare the session storage when it is missing. */
export const newSessionsLive = makeSessionsLayer(semrushProvider, true);
