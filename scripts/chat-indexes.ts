/**
 * Creates the indexes the chat (Messages in the app) and the Community need.
 * The existing database builds none at boot, so run this once when the chat is
 * deployed, before people start using it, and once more for the Community.
 *
 * DRY RUN BY DEFAULT: without --apply it connects, prints which indexes exist
 * and changes nothing. It never drops an index and touches no document.
 * IDEMPOTENT: an index that exists is left as it is.
 *
 * Connection: MONGO_URI (as the application), or --uri-env <VAR>. The database
 * name must be typed; nothing is guessed.
 *
 *   npm run chat:indexes -- --database <name>
 *   npm run chat:indexes -- --database <name> --apply
 *
 * Writing to a production database (abhigyangurukul, abhigyangurukul_console)
 * also needs --production.
 */
import 'dotenv/config';
import { ensureChatIndexes, type IndexDb } from '../src/services/chat/chatIndexes';
import { PROTECTED_DATABASES, connect, describeUri, redactUri } from './safety/lib';

function arg(flag: string): string | null {
  const index = process.argv.indexOf(flag);
  return index > -1 ? (process.argv[index + 1] ?? null) : null;
}

function refuse(message: string): never {
  console.error(message);
  process.exit(2);
}

async function main() {
  const apply = process.argv.includes('--apply');
  const database = (arg('--database') || '').trim();
  const uriEnv = (arg('--uri-env') || 'MONGO_URI').trim();
  const uri = (process.env[uriEnv] || '').trim();

  if (!database || database.startsWith('--'))
    refuse('Refusing to guess a database: pass --database <name>. Without --apply nothing is written.');
  if (!uri) refuse(`${uriEnv} is not set.`);
  if (apply && PROTECTED_DATABASES.has(database.toLowerCase()) && !process.argv.includes('--production'))
    refuse(`"${database}" is a production database. Add --production to write to it (run without --apply first).`);

  console.log(`Chat indexes: ${apply ? 'APPLY (creates the missing ones)' : 'DRY RUN (nothing is written)'}`);
  console.log(`  host       ${describeUri(uri)?.host ?? redactUri(uri)}`);
  console.log(`  database   ${database}\n`);

  const client = await connect(uri);
  try {
    const rows = await ensureChatIndexes(client.db(database) as unknown as IndexDb, apply);
    for (const { collection, key, options, state } of rows)
      console.log(`${state.padEnd(10)} ${collection} ${JSON.stringify(key)}${options.unique ? ' unique' : ''}`);
    if (rows.some((row) => row.state === 'not unique')) {
      console.log('\nAn index marked "not unique" exists without the unique rule. It was left as it is: drop it, then run this again.');
      process.exitCode = 2;
    }
    if (!apply) console.log('\nDRY RUN: nothing was written. Run it again with --apply to create the absent ones.');
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
