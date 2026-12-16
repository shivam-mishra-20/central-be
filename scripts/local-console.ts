/**
 * The platform console on this computer, with a test super admin, for trying
 * things out.
 *
 *   npm run console:local
 *
 * Starts a MongoDB of its own, this backend's platform realm on it, and the
 * console from ../platform-console, then prints the address and a login. Ctrl+C
 * stops all three and deletes the database, so every start is a clean console.
 *
 * It cannot reach a real database: safety/localHarness blanks every value .env
 * names and accepts only a database called `test` on this computer. Everything
 * listens on this computer only. Your own backend on port 5000 is not involved.
 *
 * MongoDB: the program named by MONGOD_PATH, or the newest `mongod` in
 * ~/.cache/mongodb-binaries.
 */

import { bootLocalApp, type LocalApp } from './safety/localHarness'; // first: it blanks .env
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';

const CONSOLE_DIR = path.resolve(__dirname, '..', '..', 'platform-console');
const CONSOLE_PORT = 3100;
const EMAIL = 'owner@console.test';

function mongodProgram(): string {
  const named = process.env.MONGOD_PATH;
  if (named) return named;
  const dir = path.join(os.homedir(), '.cache', 'mongodb-binaries');
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^mongod/.test(f) && !/\.(lock|md5)$/.test(f)).sort() : [];
  if (!found.length) throw new Error(`No MongoDB found in ${dir}. Set MONGOD_PATH to a mongod program.`);
  return path.join(dir, found[found.length - 1]);
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = net.createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

/**
 * Does anything answer there? Asked by connecting: Windows lets two programs
 * listen on one port, one for each kind of address.
 */
const answers = async (port: number) => {
  const at = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host, timeout: 1000 });
      const result = (yes: boolean) => () => (socket.destroy(), resolve(yes));
      socket.once('connect', result(true)).once('error', result(false)).once('timeout', result(false));
    });
  return (await Promise.all([at('127.0.0.1'), at('::1')])).includes(true);
};

async function until(what: string, ready: () => Promise<unknown>, seconds: number) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    if (await ready().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${what} did not start within ${seconds} seconds.`);
}

// The backend and the console write a lot, and the login has to stay on the
// screen: what they print goes to a file, replaced at each start.
const LOG = path.join(os.tmpdir(), 'local-console.log');
const log = fs.openSync(LOG, 'w');
const show = process.stdout.write.bind(process.stdout);
const say = (text: string) => void show(`${text}\n`);
process.stdout.write = process.stderr.write = ((text: string | Uint8Array) => fs.writeSync(log, text as string) >= 0) as typeof process.stdout.write;

const children: ChildProcess[] = [];
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-console-'));
let app: LocalApp | null = null;
let stopping = false;

function start(program: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; quiet?: boolean } = {}) {
  const child = spawn(program, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: options.quiet ? 'ignore' : ['ignore', log, log] });
  children.push(child);
  child.on('error', (error) => void stop(1, `${path.basename(program)}: ${error.message}`));
  child.on('exit', (code) => void stop(1, `${path.basename(program)} ended (${code}).`));
}

function endChildren() {
  for (const { pid, exitCode, signalCode } of children.splice(0).reverse()) {
    if (!pid || exitCode !== null || signalCode) continue;
    // With everything it started: the console runs in a process of its own.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid);
  }
}
// However this ends, nothing is left running.
process.on('exit', endChildren);

async function stop(code: number, why?: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  say(why ? `\n${why}` : '\nStopping…');
  await Promise.race([app?.close().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  endChildren();
  for (let i = 0; i < 20 && fs.existsSync(dataDir); i++) {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 250)); // the database is still letting go of its files
    }
  }
  process.exit(code);
}

async function main() {
  const next = path.join(CONSOLE_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
  if (!fs.existsSync(next)) throw new Error(`The console is not installed: run npm install in ${CONSOLE_DIR}.`);
  // Two of them in one folder would also overwrite each other's build.
  if (await answers(CONSOLE_PORT)) throw new Error(`A console is already running on port ${CONSOLE_PORT}. Stop it first.`);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    if (signal !== 'SIGBREAK' || process.platform === 'win32') process.on(signal, () => void stop(0));
  }

  say('Starting a local database…');
  const dbPort = await freePort();
  start(mongodProgram(), ['--dbpath', dataDir, '--port', String(dbPort), '--bind_ip', '127.0.0.1', '--replSet', 'local'], { quiet: true });
  await until('The database', () => answers(dbPort), 60);
  const client = new mongoose.mongo.MongoClient(`mongodb://127.0.0.1:${dbPort}/?directConnection=true`);
  const admin = client.db('admin');
  // One member is enough for transactions.
  await admin.command({ replSetInitiate: { _id: 'local', members: [{ _id: 0, host: `127.0.0.1:${dbPort}` }] } });
  await until('The database', async () => (await admin.command({ hello: 1 })).isWritablePrimary, 30);
  await client.close();

  say('Starting the backend…');
  process.env.TEST_MONGO_URI = `mongodb://127.0.0.1:${dbPort}/test?replicaSet=local`;
  app = await bootLocalApp('platform', { CORS_ORIGIN: `http://localhost:${CONSOLE_PORT}` });
  const api = `http://127.0.0.1:${app.port}`;
  const password = randomBytes(9).toString('base64url');
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
  const PlatformUser = require('../src/models/PlatformUser').default;
  await new PlatformUser({ name: 'Test Owner', email: EMAIL, password, role: 'owner', isActive: true }).save();

  // Signing in here proves the login that is about to be printed.
  const post = async (url: string, body: object, token = '') => {
    const r = await fetch(`${api}/platform-api/platform${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${url} answered ${r.status}.`);
    return (await r.json()) as { token?: string };
  };
  const { token } = await post('/login', { email: EMAIL, password });
  await post('/plans/seed-defaults', {}, token);

  say('Starting the console (the first time takes a minute)…');
  start(process.execPath, [next, 'dev', '-p', String(CONSOLE_PORT), '-H', 'localhost'], {
    cwd: CONSOLE_DIR,
    // Wins over the console's own .env.local, which names the real backend.
    env: { ...process.env, NODE_ENV: 'development', NEXT_PUBLIC_API_BASE_URL: api },
  });
  await until('The console', async () => (await fetch(`http://localhost:${CONSOLE_PORT}/`)).ok, 120);

  say(
    [
      '',
      '──────────────────────────────────────────────',
      `  Console    http://localhost:${CONSOLE_PORT}`,
      `  Email      ${EMAIL}`,
      `  Password   ${password}`,
      '',
      '  Test data only. Ctrl+C stops it and deletes everything in it.',
      `  Log: ${LOG}`,
      '──────────────────────────────────────────────',
      '',
    ].join('\n'),
  );
}

main().catch((error) => stop(1, (error as Error).message));
