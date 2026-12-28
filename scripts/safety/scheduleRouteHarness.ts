/**
 * The REAL schedule router (`/api/schedule`) over a real HTTP socket, on a
 * machine with no database and no network.
 *
 * ── What is real ────────────────────────────────────────────────────────────
 * The router and every handler in it, the real `authMiddleware` (real signed
 * tokens, the user read back by id, permissions resolved by the real RBAC
 * resolver, custom roles included), the real permission middleware, the real
 * schema validation.
 *
 * ── What is not ─────────────────────────────────────────────────────────────
 *   - MongoDB: models read and write in-memory arrays (memoryModels.ts).
 *   - Notifications: every `send*` in notificationService is a recorder, so a
 *     test can assert that a refused request notified nobody. Nothing reaches
 *     Expo, FCM or a socket.
 *   - Firebase: `firebase-admin` throws on any use, and no credential can load
 *     because every variable named in .env is blanked first (localHarness).
 *   - Redis: disabled (`REDIS_ENABLED=false`), and `ioredis` replaced by a
 *     client that never connects.
 *   - Tenancy: `TENANT_ENFORCEMENT=off`, the single-institute deployment the
 *     legacy apps run against. Permission checks do not depend on it.
 *
 * Import this module FIRST in a suite: it blanks .env before anything else
 * can read it.
 */

// The `any`s are the untyped edges this harness exists to bridge: Node's
// module cache, the Express app and parsed response bodies.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

import './localHarness'; // blanks every .env variable on import — keep first
import http from 'http';
import type { AddressInfo } from 'net';
import mongoose from 'mongoose';
import { installMemoryModels, seed } from './memoryModels';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'schedule-route-harness-secret-at-least-32-chars';
process.env.REDIS_ENABLED = 'false';
process.env.TENANT_ENFORCEMENT = 'off';
mongoose.set('bufferCommands', false);

/**
 * Yes to everything asked before a publish: the fixtures' dates are in the past
 * or the future depending on the day the tests run (dayConfirmations.ts).
 */
export const CONFIRMED = ['datePast', 'dateFarAhead', 'combinedAcrossClasses'];

// ── firebase-admin: refuse any use ──────────────────────────────────────────
const firebasePath = require.resolve('firebase-admin');
require.cache[firebasePath] = {
  id: firebasePath,
  filename: firebasePath,
  loaded: true,
  exports: new Proxy(
    {},
    {
      get(_t, prop) {
        if (
          prop === '__esModule' ||
          prop === 'then' ||
          typeof prop === 'symbol'
        )
          return undefined;
        throw new Error(
          `firebase-admin.${String(prop)} is disabled in this test`,
        );
      },
    },
  ),
} as any;

// ── ioredis: a client that never connects ───────────────────────────────────
// src/config/redis.ts opens its publisher at import even with Redis disabled.
// Without this it would keep dialling 127.0.0.1:6379 — and on a developer's
// machine with a local Redis, reach it.
{
  const { EventEmitter } = require('events');
  // Commands answering with a list answer an empty one; any other, nothing.
  const LIST_COMMANDS = new Set([
    'keys',
    'mget',
    'smembers',
    'hgetall',
    'scan',
    'lrange',
    'zrange',
  ]);
  class OfflineRedis extends EventEmitter {
    status = 'end';
    constructor() {
      super();
      return new Proxy(this, {
        get(target: any, prop) {
          if (prop in target) return target[prop];
          return async () =>
            LIST_COMMANDS.has(String(prop).toLowerCase()) ? [] : null;
        },
      });
    }
    duplicate() {
      return new OfflineRedis();
    }
    disconnect() {
      /* nothing to close */
    }
  }
  const redisPath = require.resolve('ioredis');
  const fake: any = OfflineRedis;
  fake.default = OfflineRedis;
  fake.Redis = OfflineRedis;
  fake.__esModule = true;
  require.cache[redisPath] = {
    id: redisPath,
    filename: redisPath,
    loaded: true,
    exports: fake,
  } as any;
}

installMemoryModels();

// ── Notifications: recorders ────────────────────────────────────────────────
export interface SentNotification {
  fn: string;
  args: unknown[];
}
export const sent: SentNotification[] = [];
/**
 * The staff feed's own notices, kept apart: publishing a day posts there too,
 * and `sent` is who was told about their classes.
 */
export const sentToCommunity: SentNotification[] = [];

const notificationService = require('../../src/services/notificationService');
/** The service itself, to check what it stores. Its pushes still throw (below). */
export const realNotifications = { ...notificationService };
for (const name of Object.keys(notificationService)) {
  if (
    typeof notificationService[name] === 'function' &&
    /^(send|notify)/.test(name)
  ) {
    notificationService[name] = async (...args: unknown[]) => {
      (name === 'sendCommunityNotification' ? sentToCommunity : sent).push({
        fn: name,
        args,
      });
    };
  }
}
const pushDelivery = require('../../src/services/pushDelivery');
/** The real push delivery, for a suite that gives it a recorder with `__setExpoClient` first. */
export const realPushDelivery = { ...pushDelivery };
for (const name of Object.keys(pushDelivery)) {
  // `pushContentFor` only builds the text and data of a push.
  if (
    typeof pushDelivery[name] === 'function' &&
    /^push/.test(name) &&
    name !== 'pushContentFor'
  ) {
    pushDelivery[name] = async () => {
      throw new Error(`pushDelivery.${name} must not run in this test`);
    };
  }
}

const { signLegacyToken } = require('../../src/core/auth/tokens');
const express = require('express');

// ── Users ───────────────────────────────────────────────────────────────────
export interface TestUser {
  _id: mongoose.Types.ObjectId;
  name: string;
  role: string;
  token: string;
}

/** A user in the User collection, with a legacy token for them. */
export function seedUser(
  fields: Record<string, unknown> & { name: string; role: string },
): TestUser {
  const [row] = seed('User', [
    {
      email: `${String(fields.name)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '.')}@test.local`,
      status: 'approved',
      ...fields,
    },
  ]);
  return {
    _id: row._id,
    name: fields.name,
    role: fields.role,
    token: signLegacyToken({ id: String(row._id), role: fields.role }),
  };
}

/** A custom role holding exactly these permissions. */
export function seedRole(
  name: string,
  permissions: string[],
): mongoose.Types.ObjectId {
  const [row] = seed('Role', [
    { name, permissions, isActive: true, isSystem: false },
  ]);
  return row._id;
}

// ── The server ──────────────────────────────────────────────────────────────
export interface Reply {
  status: number;
  body: any;
}

export interface Harness {
  call(
    method: string,
    path: string,
    user: TestUser | null,
    body?: unknown,
  ): Promise<Reply>;
  /** A multipart upload: one file, plus form fields. */
  upload(
    path: string,
    user: TestUser | null,
    file: { field: string; name: string; content: Buffer; type?: string } | null,
    fields?: Record<string, string>,
    method?: string,
  ): Promise<Reply>;
  close(): Promise<void>;
}

export async function bootScheduleRouter(): Promise<Harness> {
  return bootRoutes({
    '/api/schedule/days': require('../../src/routes/api/scheduleDayRoutes')
      .default,
    '/api/schedule': require('../../src/routes/api/scheduleRoutes').default,
    '/api/parent': require('../../src/routes/api/parentRoutes').default,
  });
}

/** Real routers mounted at their paths (in this order), over a real socket. */
export async function bootRoutes(
  mounts: Record<string, unknown>,
): Promise<Harness> {
  const app = express();
  app.use(express.json());
  for (const [path, router] of Object.entries(mounts)) app.use(path, router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (server.address() as AddressInfo).port;
  const replyOf = async (
    res: Awaited<ReturnType<typeof fetch>>,
  ): Promise<Reply> => {
    const raw = await res.text();
    let parsed: any = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* a non-JSON body is itself informative */
    }
    return { status: res.status, body: parsed };
  };

  return {
    async call(method, path, user, body) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(user ? { authorization: `Bearer ${user.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return replyOf(res);
    },
    async upload(path, user, file, fields = {}, method = 'POST') {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields))
        form.append(name, value);
      if (file)
        form.append(
          file.field,
          new Blob([new Uint8Array(file.content)], file.type ? { type: file.type } : undefined),
          file.name,
        );
      return replyOf(
        await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: user ? { authorization: `Bearer ${user.token}` } : {},
          body: form,
        }),
      );
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ── Checks ──────────────────────────────────────────────────────────────────
let checks = 0;
let failures = 0;

export function check(label: string, ok: boolean, detail = ''): boolean {
  checks++;
  if (ok) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`);
  }
  return ok;
}

export function section(title: string): void {
  console.log(`\n${title}`);
}

export function finish(): never {
  console.log(`\n  ${checks - failures}/${checks} checks passed.\n`);
  process.exit(failures ? 1 : 0);
}
