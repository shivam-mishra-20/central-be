/**
 * The real Express app on a THROWAWAY LOCAL database, for suites that must run
 * in either realm.
 *
 * ── Why not e2eHarness ──────────────────────────────────────────────────────
 * `bootScratchApp` derives a scratch database from MONGO_URI, so it needs the
 * developer's .env and a real cluster. This one never reads a value from .env:
 * it takes TEST_MONGO_URI, refuses anything but a loopback host and a database
 * named exactly `test` (checked again after connecting), and blanks every
 * variable .env names so nothing else can leak in. Firebase gets a generated
 * fake service account, because the repository root may hold a real one.
 */

import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import type { AddressInfo } from 'net';

const REPO = path.resolve(__dirname, '..', '..');

export type Realm = 'existing' | 'platform';

/** Throws unless every host is loopback and the database is exactly `test`. */
export function assertLocalTestDatabase(uri: string): void {
  let hosts: string[] = [];
  let db = '';
  const match = uri.match(/^mongodb:\/\/(?:[^@/]*@)?([^/?]+)\/([^?]*)/);
  if (match) {
    hosts = match[1].split(',').map((h) => h.replace(/:\d+$/, ''));
    db = match[2];
  }
  if (!hosts.length || !hosts.every((h) => h === '127.0.0.1' || h === 'localhost') || db !== 'test') {
    throw new Error(`REFUSED: this suite runs only on a local database named "test" (got ${hosts.join(',') || '?'}/${db || '?'}).`);
  }
}

function blankDotEnvNames(): void {
  const file = path.join(REPO, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const name = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    // Set, even to '': dotenv never overrides a variable that already exists.
    if (name) process.env[name] = '';
  }
}

// On import, before any other module can call dotenv: import this file first
// and no value from .env ever enters the process.
blankDotEnvNames();

function fakeFirebaseDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'central-be-test-'));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(
    path.join(dir, 'firebase-admin.json'),
    JSON.stringify({
      type: 'service_account',
      project_id: 'local-test-project',
      private_key_id: 'local-test-key',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      client_email: 'local-test@local-test-project.iam.gserviceaccount.com',
      client_id: '1',
      token_uri: 'http://127.0.0.1:9/token',
    }),
  );
  return dir;
}

export interface LocalApp {
  port: number;
  mongoose: typeof import('mongoose');
  close: () => Promise<void>;
}

export async function bootLocalApp(realm: Realm, extraEnv: Record<string, string> = {}): Promise<LocalApp> {
  const uri = process.env.TEST_MONGO_URI || '';
  assertLocalTestDatabase(uri);

  const secret = crypto.randomBytes(32).toString('hex');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    MONGO_URI: uri,
    MONGODB_URI: '',
    PLATFORM_MONGODB_URI: '',
    MONGO_URI_DIRECT: '',
    PLATFORM_MONGODB_URI_DIRECT: '',
    QUESTION_DATABASE_URI: '',
    JWT_SECRET: secret,
    PLATFORM_JWT_SECRET: '',
    CONFIG_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    REDIS_ENABLED: 'false',
    REDIS_URL: 'redis://127.0.0.1:9',
    ENABLE_CRON: 'false',
    PLATFORM_ENABLE_CRON: 'false',
    PPT_WORKER_EMBEDDED: 'false',
    AI_WORKERS_EMBEDDED: 'false',
    APP_BUILD_WORKER_EMBEDDED: 'false',
    WORKER_ROLE: 'api',
    FIREBASE_STORAGE_BUCKET: 'local-test-bucket-does-not-exist',
    FIREBASE_ADMIN_CREDENTIALS_BASE64: '',
    GLOBAL_RATE_LIMIT_MAX: '1000000',
    AUTH_RATE_LIMIT_MAX: '100000',
    PUBLIC_FORM_RATE_LIMIT_MAX: '100000',
    PASSWORD_RESET_RATE_LIMIT_MAX: '100000',
    SERVICE_REALM: realm,
    // Left as production leaves it: the existing realm must ignore it.
    TENANT_MODE: 'claim',
    TENANT_ENFORCEMENT: realm === 'platform' ? process.env.E2E_TENANT_ENFORCEMENT || 'warn' : '',
    ORG_ID: '',
    LEGACY_DATA_ORG_ID: '',
    LEGACY_DB_NAMES: realm === 'existing' ? 'test' : '',
    ADMIN_EMAIL: '',
    ADMIN_PASSWORD: '',
    ...extraEnv,
  });

  const runDir = fakeFirebaseDirectory();
  const cwd = process.cwd();
  process.chdir(runDir);
  process.on('unhandledRejection', () => {
    /* mirrors server.ts tolerance */
  });

  /* eslint-disable @typescript-eslint/no-var-requires */
  if (realm === 'platform') {
    process.env.JWT_SECRET = require('../../src/core/realm/realm').platformJwtSecret(process.env);
  }
  require('../../src/core/tenancy/dataSource').applyDataSourcePolicy();
  require('../../src/core/tenancy').registerTenancy();
  const mongoose = require('mongoose');
  // The existing system's database is never indexed or created in from code.
  const options = realm === 'existing' ? { autoIndex: false, autoCreate: false } : {};
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000, ...options });
  const { host, port: dbPort, db } = mongoose.connection;
  assertLocalTestDatabase(`mongodb://${host}:${dbPort}/${db.databaseName}`);

  const app = require('../../src/app').default || require('../../src/app');
  /* eslint-enable @typescript-eslint/no-var-requires */
  // The platform's declared indexes are built in the background after
  // connecting; a suite that starts sooner would race its unique constraints.
  if (realm === 'platform') {
    await Promise.all(
      mongoose.modelNames().map((name: string) =>
        mongoose
          .model(name)
          .init()
          .catch((error: Error) => console.warn(`[localHarness] ${name}: ${error.message.slice(0, 200)}`)),
      ),
    );
  }
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));

  return {
    port: (server.address() as AddressInfo).port,
    mongoose,
    close: async () => {
      server.close();
      await mongoose.disconnect();
      process.chdir(cwd);
      fs.rmSync(runDir, { recursive: true, force: true });
    },
  };
}
