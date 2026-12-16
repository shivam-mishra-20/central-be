/**
 * Create a super admin for the platform console: a staff account with the role
 * `owner`, which may do everything, in every institute.
 *
 *   npx ts-node --transpile-only scripts/create-console-owner.ts \
 *     --database <platform database name> --email you@example.com --name "Your Name"
 *
 * The password is asked for once and shows on screen as it is typed. It is never
 * stored in the clear or taken as an argument, where it would stay in the
 * shell's history. Until it has been typed nothing is changed, so Ctrl+C is
 * always safe.
 *
 * ── When to use it ──────────────────────────────────────────────────────────
 * bootstrap-platform-owner.ts makes the FIRST owner and refuses once there is
 * one. This is for when there is one and nobody can sign in as them. While
 * somebody can, add staff in the console instead: it records who did it.
 *
 * It only ever adds an account. An address that already has one is refused, and
 * nobody's password, role or two-factor sign-in is changed. The new owner can
 * then disable the old account in the console.
 *
 * The PLATFORM database only, and only when its name is typed: see
 * scripts/platformTarget.ts.
 */

import 'dotenv/config';
import { createInterface } from 'readline';
import mongoose from 'mongoose';
import { registerTenancy } from '../src/core/tenancy';
import { platformDatabaseTarget, Refused } from './platformTarget';

const MIN_PASSWORD = 6;
const MAX_PASSWORD = 200; // what the sign-in accepts

const arg = (flag: string) => {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1]?.trim() : undefined;
};

/** Asks once; what is typed shows on screen. Ctrl+C or end of input cancels. */
async function readPassword(): Promise<string> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const password = await new Promise<string>((resolve, reject) => {
    let answered = false;
    input.once('close', () => {
      if (!answered) reject(new Refused('Cancelled. Nothing was changed.'));
    });
    input.question(`Password, at least ${MIN_PASSWORD} characters: `, (answer) => {
      answered = true;
      input.close();
      resolve(answer);
    });
  });
  if (password.length < MIN_PASSWORD) throw new Refused(`The password must have at least ${MIN_PASSWORD} characters.`);
  if (password.length > MAX_PASSWORD) throw new Refused(`The password can have at most ${MAX_PASSWORD} characters.`);
  return password;
}

async function main() {
  const { uri, name: database } = platformDatabaseTarget(arg('--database'));
  const email = arg('--email')?.toLowerCase() ?? '';
  const name = arg('--name') ?? '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Refused('Pass --email with the address they will sign in with.');
  if (!name || name.startsWith('--')) throw new Refused('Pass --name "Their Name".');

  // Before any model exists, as in server.ts. And no index or collection is
  // built by connecting: this adds one account and nothing else.
  registerTenancy();
  /* eslint-disable @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports */
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000, autoIndex: false, autoCreate: false });
  try {
    const connected = mongoose.connection.db?.databaseName;
    if (connected !== database) throw new Refused(`Connected to "${connected}", not "${database}". Nothing was changed.`);
    const PlatformUser = require('../src/models/PlatformUser').default;
    const { recordPlatformEvent } = require('../src/core/platform/audit') as typeof import('../src/core/platform/audit');

    if (await PlatformUser.exists({ email })) {
      throw new Refused(`${email} already has a console account. It was not changed; use another address.`);
    }
    const owners = await PlatformUser.countDocuments({ role: 'owner', isActive: true });
    console.log(`Database: ${database}\nActive owners now: ${owners}\nTo be created: ${name} <${email}>, owner. Ctrl+C to stop.\n`);

    const password = await readPassword();
    // save(), because hashing the password is the model's doing.
    const owner = await new PlatformUser({ name, email, password, role: 'owner', isActive: true }).save();
    await recordPlatformEvent({
      action: 'platform.owner.create',
      entity: 'PlatformUser',
      entityId: String(owner._id),
      metadata: { email, role: 'owner', via: 'scripts/create-console-owner.ts' },
    });
    console.log(`Created. Sign in to the console as ${email}, then turn on two-factor sign-in in Settings.`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  // The message only: the error itself can contain the document being saved.
  console.error(error instanceof Refused ? `REFUSED: ${error.message}` : `FAILED: ${(error as Error).message}`);
  process.exitCode = 1;
});
