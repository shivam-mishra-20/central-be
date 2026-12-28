/**
 * The life of a date's daily schedule: a draft is saved, published as a
 * version, corrected, cleared, put back to an earlier version, or withdrawn.
 *
 * ── One way to change a published day ───────────────────────────────────────
 * Publishing, restoring and clearing all hand the day's full list of classes to
 * `replaceDay`. It writes only the rows that differ, keeps the result as a new
 * version, and works out who has to be told. Single-class edits write their own
 * row and go through `recordingEdits`, which does the same bookkeeping.
 *
 * ── Unpublishing ────────────────────────────────────────────────────────────
 * Clearing a date publishes it without classes; unpublishing takes the date's
 * schedule back, so that the weekly timetable applies to it again
 * (`unpublishDay`). It is a version too, without classes, and numbers go on
 * from it: `firstVersion` says where the date's present life began.
 *
 * ── If it is cut off half way ───────────────────────────────────────────────
 * Everything is one transaction where the database has them. Where it does not
 * (a developer's own mongod), the rows are written before the version and the
 * date's earlier classes are kept on the ScheduleDay until the end, so sending
 * the same publish again finishes it and still tells people what changed.
 *
 * ── Dates from before versions ──────────────────────────────────────────────
 * A date can have daily classes and no ScheduleDay. It counts as published
 * (classesForDate.ts). The first change to it keeps those classes as version 1,
 * so they can be restored too; scripts/schedule-days-backfill.ts does that for
 * every such date at once.
 */

import type { ClientSession } from 'mongoose';
import { getScheduleRooms, roomLabel } from '../../core/config/scheduleRooms';
import { inTransaction } from '../../core/db/transaction';
import { requireTenantScope } from '../../core/tenancy';
import Schedule, { type ScheduleSource } from '../../models/Schedule';
import ScheduleDay, {
  type DayStatusName,
  type IDaySource,
} from '../../models/ScheduleDay';
import ScheduleDayVersion, {
  type DayAction,
  type IChangeSummary,
} from '../../models/ScheduleDayVersion';
import User from '../../models/User';
import { logAudit } from '../../utils/logger';
import { publishCommunityEvent } from '../community/communityEvents';
import {
  sendScheduleNotification,
  sendTeacherNotification,
} from '../notificationService';
import {
  andClauses,
  customDateClause,
  customDateFields,
  customRangeClause,
  customRowDateKey,
  dailyRowsClause,
} from './classesForDate';
import { checkDay, dayRowsFrom, type DayEntry } from './dayChecks';
import {
  confirmationsFor,
  unconfirmed,
  type Confirmation,
} from './dayConfirmations';
import {
  bodyOf,
  messagesFor,
  withdrawnMessages,
  type DayMessages,
} from './dayMessages';
import {
  classKey,
  dayRowOf,
  diffRows,
  isEmptyDiff,
  teachersOf,
  type DayRow,
  type People,
} from './dayRows';
import type { ValidationIssue } from './scheduleValidator';
import { loadPeople } from './teacherIdentity';

/** A refusal, in the words the admin should read. */
export class DayError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const draftMovedOn = () =>
  new DayError(
    409,
    'This draft was changed or published by someone else in the meantime. Open it again to see where it stands.',
    { code: 'DRAFT_CHANGED' },
  );
const dayMovedOn = () =>
  new DayError(
    409,
    'This day was changed by someone else in the meantime. Look at it again before you publish.',
    { code: 'DAY_CHANGED' },
  );

/** More classes than any institute has in a day; only there to bound the request. */
const MOST_ROWS = 500;

// ─── Reading ─────────────────────────────────────────────────────────────────

/** A stored day as these functions read it. */
interface DayDoc {
  dateKey: string;
  status: DayStatusName;
  publishedVersion: number;
  firstVersion?: number;
  publishedAt?: Date;
  publishedBy?: unknown;
  draft?: {
    rows: DayEntry[];
    source: IDaySource;
    review?: Record<string, unknown>;
    flags?: ValidationIssue[];
    updatedAt: Date;
    updatedBy?: unknown;
  };
  publishing?: { rows: unknown[] };
}

/** An active class of the day, with the row it is stored in. */
type CurrentRow = DayRow & {
  _id: unknown;
  createdAt?: Date;
  createdBy?: unknown;
};

const STATUS_FIELDS =
  'dateKey status publishedVersion publishedAt publishedBy draft.source draft.updatedAt draft.updatedBy draft.flags';

async function findDay(
  dateKey: string,
  session?: ClientSession,
): Promise<DayDoc | null> {
  const day = await ScheduleDay.findOne({
    ...requireTenantScope('schedule day'),
    dateKey,
  })
    .session(session ?? null)
    .lean();
  return day as unknown as DayDoc | null;
}

async function classesOf(
  dateKey: string,
  session?: ClientSession,
): Promise<CurrentRow[]> {
  const rows = await Schedule.find(
    andClauses(
      requireTenantScope('schedule day classes'),
      dailyRowsClause(dateKey),
    ),
  )
    .session(session ?? null)
    .lean();
  return (rows as unknown as CurrentRow[]).map((row) => ({
    ...dayRowOf(row),
    _id: row._id,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
  }));
}

/** User ids → their names, for "published by". */
async function namesOf(ids: unknown[]): Promise<(id: unknown) => string> {
  const wanted = Array.from(new Set(ids.filter(Boolean).map(String)));
  const users = wanted.length
    ? await User.find({ _id: { $in: wanted } })
        .select('name')
        .lean()
    : [];
  const names = new Map(
    (users as unknown as { _id: unknown; name?: string }[]).map((user) => [
      String(user._id),
      user.name ?? '',
    ]),
  );
  return (id) => names.get(String(id ?? '')) ?? '';
}

const stamp = (date: Date | undefined) =>
  date ? new Date(date).toISOString() : null;

export interface DayStatus {
  dateKey: string;
  status: DayStatusName;
  /** 0 for a date that is live from before versions were kept. */
  publishedVersion: number;
  /** When, and by whom, that version was made; for an unpublished date, when it was withdrawn. */
  publishedAt: string | null;
  publishedBy: string;
  /** Null when nobody is working on a new version. */
  draft: {
    updatedAt: string | null;
    updatedBy: string;
    source: IDaySource;
    /** Rows that stop it being published. */
    errors: number;
  } | null;
}

function statusOf(day: DayDoc, nameOf: (id: unknown) => string): DayStatus {
  const blocked = new Set(
    (day.draft?.flags ?? [])
      .filter((flag) => flag.severity === 'error')
      .map((flag) => flag.tempId ?? flag.message),
  );
  return {
    dateKey: day.dateKey,
    status: day.status,
    publishedVersion: day.publishedVersion ?? 0,
    publishedAt: stamp(day.publishedAt),
    publishedBy: nameOf(day.publishedBy),
    draft: day.draft
      ? {
          updatedAt: stamp(day.draft.updatedAt),
          updatedBy: nameOf(day.draft.updatedBy),
          source: day.draft.source,
          errors: blocked.size,
        }
      : null,
  };
}

/** Every date in a range that is published, was, or is being drafted. */
export async function listDays(
  fromKey: string,
  toKey: string,
): Promise<DayStatus[]> {
  const scope = requireTenantScope('schedule days');
  const [found, rows] = await Promise.all([
    ScheduleDay.find({ ...scope, dateKey: { $gte: fromKey, $lte: toKey } })
      .select(STATUS_FIELDS)
      .lean(),
    Schedule.find(
      andClauses(
        scope,
        { scheduleType: 'custom', isActive: true },
        customRangeClause(fromKey, toKey),
      ),
    )
      .select('dateKey date')
      .lean(),
  ]);
  const days = found as unknown as DayDoc[];
  const nameOf = await namesOf(
    days.flatMap((day) => [day.publishedBy, day.draft?.updatedBy]),
  );
  const byDate = new Map(
    days.map((day) => [day.dateKey, statusOf(day, nameOf)]),
  );
  // Dates from before versions are live, whatever is being drafted for them.
  for (const row of rows) {
    const dateKey = customRowDateKey(row as { dateKey?: unknown });
    if (!dateKey) continue;
    const known = byDate.get(dateKey);
    if (known) known.status = 'published';
    else
      byDate.set(dateKey, {
        dateKey,
        status: 'published',
        publishedVersion: 0,
        publishedAt: null,
        publishedBy: '',
        draft: null,
      });
  }
  return [...byDate.values()].sort((a, b) =>
    a.dateKey.localeCompare(b.dateKey),
  );
}

/** A date with its whole draft, checked as things stand now. Null when there is nothing to say about it. */
export async function getDay(dateKey: string) {
  const [status] = await listDays(dateKey, dateKey);
  if (!status) return null;
  const draft = status.draft ? (await findDay(dateKey))?.draft : undefined;
  if (!draft) return { ...status, draft: null };
  const { issues } = await checkDay(dateKey, draft.rows, draft.source.type);
  return {
    ...status,
    draft: {
      ...status.draft,
      // Read together with the rows, so the two always belong together.
      updatedAt: stamp(draft.updatedAt),
      rows: draft.rows,
      review: draft.review ?? {},
      issues,
    },
  };
}

// ─── Drafts ──────────────────────────────────────────────────────────────────

/**
 * A request's JSON, safe to store as it is: plain keys only (none that a
 * database could read as an operator or a path), and nothing nested without end.
 */
function plain(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.slice(0, 4000);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value === null || typeof value !== 'object' || depth > 8) return null;
  if (Array.isArray(value)) return value.map((item) => plain(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => /^[\w-]+$/.test(key) && item !== undefined)
      .map(([key, item]) => [key, plain(item, depth + 1)]),
  );
}

function sourceFrom(value: unknown): IDaySource | undefined {
  const source = (value ?? {}) as Partial<IDaySource>;
  const { type } = source;
  if (type !== 'excel' && type !== 'photo' && type !== 'manual')
    return undefined;
  const short = (text: unknown, length: number) =>
    typeof text === 'string' && text.trim()
      ? text.trim().slice(0, length)
      : undefined;
  return {
    type,
    fileName: short(source.fileName, 255),
    sheetName: short(source.sheetName, 80),
    fileHash: short(source.fileHash, 64),
  };
}

/**
 * Save a date's draft. The caller names the draft it edited (`baseUpdatedAt`,
 * null for "there was none"), so two people never overwrite each other unseen;
 * a new import (`replace`) takes the place of whatever was there.
 */
export async function saveDraft(input: {
  dateKey: string;
  rows: unknown;
  /** Kept from the draft when left out, as is `review`. */
  source?: unknown;
  review?: unknown;
  baseUpdatedAt?: unknown;
  replace?: boolean;
  userId: string;
}): Promise<{ updatedAt: string; valid: boolean; issues: ValidationIssue[] }> {
  const { dateKey } = input;
  if (!Array.isArray(input.rows) || input.rows.length > MOST_ROWS)
    throw new DayError(400, `rows must be a list of at most ${MOST_ROWS}.`);

  const scope = requireTenantScope('schedule draft');
  const day = await findDay(dateKey);
  const held = day?.draft;
  if (
    !input.replace &&
    stamp(held?.updatedAt) !== (input.baseUpdatedAt ?? null)
  )
    throw draftMovedOn();

  const source = sourceFrom(input.source) ?? held?.source;
  if (!source)
    throw new DayError(400, 'source.type must be excel, photo or manual.');
  const rows = plain(input.rows) as DayEntry[];
  const { issues, valid } = await checkDay(dateKey, rows, source.type);

  // Always later than the draft it replaces: this is also its revision.
  const updatedAt = new Date(
    Math.max(Date.now(), new Date(held?.updatedAt ?? 0).getTime() + 1),
  );
  const saved = await ScheduleDay.findOneAndUpdate(
    {
      ...scope,
      dateKey,
      // Nobody else's save slipped in since it was read above.
      ...(day && !input.replace
        ? { 'draft.updatedAt': held?.updatedAt ?? null }
        : {}),
    },
    {
      $set: {
        draft: {
          rows,
          flags: issues.filter((issue) => issue.severity !== 'info'),
          source,
          review: plain(input.review ?? held?.review ?? {}),
          updatedAt,
          updatedBy: input.userId,
        },
      },
      ...(day
        ? {}
        : { $setOnInsert: { status: 'draft', publishedVersion: 0 } }),
    },
    { new: true, upsert: !day },
  );
  if (!saved) throw draftMovedOn();
  return { updatedAt: updatedAt.toISOString(), valid, issues };
}

/** Throw a date's draft away. What is published stays as it is. */
export async function discardDraft(
  dateKey: string,
  baseUpdatedAt?: string,
): Promise<void> {
  const scope = requireTenantScope('schedule draft');
  const day = await findDay(dateKey);
  if (!day?.draft) return;
  if (baseUpdatedAt && stamp(day.draft.updatedAt) !== baseUpdatedAt)
    throw draftMovedOn();
  if (day.status === 'draft' && !day.publishing)
    // Nothing is left to say about a date that was never published.
    await ScheduleDay.deleteOne({ ...scope, dateKey, status: 'draft' });
  else
    await ScheduleDay.updateOne(
      { ...scope, dateKey },
      { $unset: { draft: 1 } },
    );
}

// ─── Versions and messages ───────────────────────────────────────────────────

interface DayChange {
  action: DayAction;
  source: IDaySource;
  /** Every class the day is to have. */
  rows: DayRow[];
  userId: string;
  restoredFrom?: number;
  /** The draft being published; it must still be this one, and is used up. */
  draftUpdatedAt?: string;
  /** The version the admin was looking at, when they said. */
  fromVersion?: number;
  /** The questions the admin answered yes to. Absent: nothing is asked (Clear Day). */
  confirmed?: unknown[];
}

export interface DayOutcome {
  /** False when the day already was exactly this: nothing written, nobody told. */
  changed: boolean;
  version: number;
  firstPublish: boolean;
  summary: IChangeSummary & { unchanged: number };
  messages: DayMessages;
}

const NO_MESSAGES: DayMessages = { batches: [], teachers: [] };

/** The accounts of everyone teaching these classes. */
const peopleOf = (rows: DayRow[]): Promise<People> =>
  loadPeople(
    rows.flatMap((row) =>
      teachersOf(row).flatMap((teacher) => (teacher.id ? [teacher.id] : [])),
    ),
  );

/** What going from `before` to `after` means, for the admin and for everyone else. */
async function compare(dateKey: string, before: DayRow[], after: DayRow[]) {
  const [{ rooms }, people] = await Promise.all([
    getScheduleRooms(),
    peopleOf([...before, ...after]),
  ]);
  const diff = diffRows(dateKey, before, after, people);
  return {
    people,
    differs: !isEmptyDiff(diff),
    summary: {
      added: diff.added.length,
      changed: diff.changed.length,
      removed: diff.removed.length,
      unchanged: diff.unchanged,
    },
    messages: messagesFor({
      dateKey,
      before,
      after,
      people,
      roomName: (room) => (room === null ? '' : roomLabel(rooms, room)),
    }),
  };
}

/**
 * Keep the day's classes as a version, and mark the date published at it (or
 * unpublished by it).
 */
async function saveVersion(
  dateKey: string,
  version: number,
  fields: {
    rows: DayRow[];
    action: DayAction;
    source: IDaySource;
    summary: IChangeSummary;
    restoredFrom?: number;
    publishedAt: Date;
    publishedBy: unknown;
  },
  options: {
    session?: ClientSession;
    spendDraft?: boolean;
    /** The date was not published before: its first version, or the first again. */
    first?: boolean;
  } = {},
): Promise<void> {
  const scope = requireTenantScope('schedule day version');
  const { session, spendDraft, first } = options;
  const { publishedAt, publishedBy } = fields;
  // By its number, so that a publish sent again writes the same version again.
  await ScheduleDayVersion.findOneAndUpdate(
    { ...scope, dateKey, version },
    { $set: fields },
    { upsert: true, setDefaultsOnInsert: true, session },
  );
  await ScheduleDay.findOneAndUpdate(
    { ...scope, dateKey },
    {
      $set: {
        status: fields.action === 'unpublish' ? 'unpublished' : 'published',
        publishedVersion: version,
        ...(first ? { firstVersion: version } : {}),
        publishedAt,
        publishedBy,
      },
      $unset: { publishing: 1, ...(spendDraft ? { draft: 1 } : {}) },
    },
    { upsert: true, session },
  );
}

/**
 * The day before a change: its classes, its version, and whether it is
 * published. Classes from before versions are kept as version 1 first.
 */
async function standingOf(dateKey: string, session?: ClientSession) {
  const day = await findDay(dateKey, session);
  const classes = await classesOf(dateKey, session);
  const published = day?.status === 'published';
  // A first publish that was cut off has classes too, but they are its own.
  if (published || day?.publishing || !classes.length)
    return { day, classes, published, version: day?.publishedVersion ?? 0 };

  const newest = classes.reduce((a, b) =>
    Number(a.createdAt ?? 0) >= Number(b.createdAt ?? 0) ? a : b,
  );
  await saveVersion(
    dateKey,
    1,
    {
      rows: classes.map(dayRowOf),
      action: 'existing',
      source: { type: newest.source ?? 'manual' },
      summary: { added: classes.length, changed: 0, removed: 0 },
      publishedAt: newest.createdAt ?? new Date(),
      publishedBy: newest.createdBy,
    },
    { session, first: true },
  );
  return { day, classes, published: true, version: 1 };
}

// ─── Changing a day ──────────────────────────────────────────────────────────

/** A DayRow as the fields of a stored class; undefined where the class has none. */
function storedFields(row: DayRow): Record<string, unknown> {
  return {
    ...row,
    roomNumber: row.roomNumber ?? undefined,
    source: row.source ?? ('manual' satisfies ScheduleSource),
  };
}

/** The same as an update: what the class no longer has is removed, not left over. */
function updateTo(row: DayRow, extra: Record<string, unknown> = {}) {
  const fields = Object.entries({ ...storedFields(row), ...extra });
  const gone = fields.filter(([, value]) => value === undefined);
  return {
    $set: Object.fromEntries(fields.filter(([, value]) => value !== undefined)),
    ...(gone.length
      ? { $unset: Object.fromEntries(gone.map(([field]) => [field, 1])) }
      : {}),
  };
}

/** Write the rows that differ, and only those. */
async function writeRows(
  dateKey: string,
  classes: CurrentRow[],
  next: DayRow[],
  people: People,
  userId: string,
  session?: ClientSession,
): Promise<void> {
  const scope = requireTenantScope('schedule day classes');
  const { added, changed, removed } = diffRows(dateKey, classes, next, people);
  if (removed.length)
    await Schedule.updateMany(
      { ...scope, _id: { $in: removed.map((row) => row._id) } },
      { $set: { isActive: false } },
      { session },
    );
  for (const { from, to } of changed)
    await Schedule.updateOne({ ...scope, _id: from._id }, updateTo(to), {
      session,
    });
  if (!added.length) return;

  // A class that was taken off this date comes back as the row it was: a
  // teacher's report of it (EOD.scheduleId) still names that row.
  const retired = await Schedule.find(
    andClauses(
      scope,
      { scheduleType: 'custom', isActive: false },
      customDateClause(dateKey),
    ),
  )
    .sort({ updatedAt: -1 })
    .session(session ?? null)
    .lean();
  const retiredIds = new Map<string, unknown[]>();
  for (const row of retired) {
    const key = classKey(dateKey, dayRowOf(row));
    retiredIds.set(key, [...(retiredIds.get(key) ?? []), row._id]);
  }
  const fresh: DayRow[] = [];
  for (const row of added) {
    const _id = retiredIds.get(classKey(dateKey, row))?.shift();
    if (_id)
      await Schedule.updateOne(
        { ...scope, _id },
        updateTo(row, { isActive: true }),
        { session },
      );
    else fresh.push(row);
  }
  if (fresh.length)
    await Schedule.insertMany(
      fresh.map((row) => ({
        ...storedFields(row),
        scheduleType: 'custom' as const,
        ...customDateFields(dateKey),
        createdBy: userId,
        isActive: true,
      })),
      { session },
    );
}

/**
 * Make the date's classes exactly `change.rows`, keep that as a version, and
 * tell the people it changes something for (Clear Day tells nobody).
 */
async function replaceDay(
  dateKey: string,
  change: DayChange,
): Promise<DayOutcome> {
  const scope = requireTenantScope('schedule day');
  const { action, source, rows, userId, restoredFrom } = change;
  const spendDraft = change.draftUpdatedAt !== undefined;

  const outcome = await inTransaction(async (session): Promise<DayOutcome> => {
    const standing = await standingOf(dateKey, session);
    const { day, classes, published, version } = standing;
    if (spendDraft && stamp(day?.draft?.updatedAt) !== change.draftUpdatedAt)
      throw draftMovedOn();
    if (change.fromVersion !== undefined && change.fromVersion !== version)
      throw dayMovedOn();

    const before = (day?.publishing?.rows ?? classes).map(dayRowOf);
    const { people, differs, summary, messages } = await compare(
      dateKey,
      before,
      rows,
    );
    // `publishing` left over means the rows may be written and the version not.
    if (published && !differs && !day?.publishing) {
      if (spendDraft)
        await ScheduleDay.updateOne(
          { ...scope, dateKey },
          { $unset: { draft: 1 } },
          { session },
        );
      return {
        changed: false,
        version,
        firstPublish: false,
        summary,
        messages: NO_MESSAGES,
      };
    }

    if (change.confirmed) {
      const open = unconfirmed(
        confirmationsFor(dateKey, before, rows),
        change.confirmed,
      );
      if (open.length)
        throw new DayError(
          409,
          `Confirm this first: ${open.map(({ message }) => message).join(' ')}`,
          { code: 'CONFIRMATION_NEEDED', confirmations: open },
        );
    }

    // No transaction to undo a publish that stops half way: see the header.
    if (!session && !day?.publishing)
      await ScheduleDay.findOneAndUpdate(
        { ...scope, dateKey },
        { $set: { publishing: { rows: before } } },
        { upsert: true },
      );
    await writeRows(dateKey, classes, rows, people, userId, session);
    await saveVersion(
      dateKey,
      version + 1,
      {
        rows,
        action,
        source,
        summary: {
          added: summary.added,
          changed: summary.changed,
          removed: summary.removed,
        },
        ...(restoredFrom ? { restoredFrom } : {}),
        publishedAt: new Date(),
        publishedBy: userId,
      },
      { session, spendDraft, first: !published },
    );
    return {
      changed: true,
      version: version + 1,
      firstPublish: !published,
      summary,
      messages: action === 'clear' ? NO_MESSAGES : messages,
    };
  });
  announce(dateKey, action, userId, outcome);
  return outcome;
}

/**
 * After the change is saved: one message each, and the audit log. Never holds
 * up the answer, and a message that fails stops no other.
 */
function announce(
  dateKey: string,
  action: DayAction,
  userId: string,
  { changed, version, firstPublish, summary, messages }: DayOutcome,
): void {
  if (!changed) return;
  const failed = (error: unknown) =>
    console.error('[schedule/days] notification failed:', error);
  for (const message of messages.batches)
    sendScheduleNotification(
      message.title,
      bodyOf(message),
      message.classLevel,
      message.batch || undefined,
      dateKey,
    ).catch(failed);
  for (const message of messages.teachers)
    sendTeacherNotification(
      message.teacherId,
      message.title,
      bodyOf(message),
      'schedule',
      dateKey,
    ).catch(failed);
  // The staff feed hears of a whole day, not of each class corrected on it.
  if (action === 'publish' || action === 'restore')
    void publishCommunityEvent({
      type: 'schedule_published',
      dateKey,
      version,
      firstPublish,
      actorId: userId,
    });
  void logAudit(userId, `schedule.day.${action}`, dateKey, {
    version,
    ...summary,
  });
}

// ─── Publish, restore, clear, unpublish ──────────────────────────────────────

/** The draft's rows as classes, or what still has to be fixed on them. */
async function draftToPublish(dateKey: string, day: DayDoc | null) {
  if (!day?.draft)
    throw new DayError(404, 'This date has no draft to publish.');
  const { rows: entries, source, updatedAt } = day.draft;
  const { valid, issues, batchRules } = await checkDay(
    dateKey,
    entries,
    source.type,
  );
  return {
    valid,
    issues,
    source,
    draftUpdatedAt: stamp(updatedAt) as string,
    rows: valid
      ? await dayRowsFrom(entries, { source: source.type, batchRules })
      : [],
  };
}

async function versionToRestore(dateKey: string, version: unknown) {
  const number = Number(version);
  const found = Number.isInteger(number)
    ? await ScheduleDayVersion.findOne({
        ...requireTenantScope('schedule day version'),
        dateKey,
        version: number,
        // Nothing was published then; Clear Day is the way to a day without classes.
        action: { $ne: 'unpublish' },
      }).lean()
    : null;
  if (!found) throw new DayError(404, 'That version does not exist.');
  const { rows, source } = found as unknown as {
    rows: unknown[];
    source: IDaySource;
  };
  return { version: number, source, rows: rows.map(dayRowOf) };
}

/**
 * What publishing the draft, or restoring a version, would do. Writes nothing.
 * A version that was live once can be restored whatever is wrong with it now (a
 * teacher has gone on leave since), so there `issues` is for the admin to weigh.
 */
export async function previewDay(dateKey: string, version?: unknown) {
  const day = await findDay(dateKey);
  const classes = (await classesOf(dateKey)).map(dayRowOf);
  const published = day?.status === 'published' || classes.length > 0;
  const about = {
    firstPublish: !published,
    // The number those classes are given by the first change to the date.
    publishedVersion: day?.publishedVersion || (published ? 1 : 0),
  };

  let rows: DayRow[];
  let draft: {
    valid: boolean;
    issues: ValidationIssue[];
    draftUpdatedAt: string | null;
  };
  if (version === undefined) {
    const found = await draftToPublish(dateKey, day);
    rows = found.rows;
    draft = found;
  } else {
    rows = (await versionToRestore(dateKey, version)).rows;
    const checked = rows.length
      ? await checkDay(dateKey, rows)
      : { issues: [] as ValidationIssue[] };
    draft = {
      valid: true,
      issues: checked.issues.filter((issue) => issue.severity === 'error'),
      draftUpdatedAt: null,
    };
  }
  const { valid, issues, draftUpdatedAt } = draft;
  if (!valid)
    return {
      ...about,
      valid,
      issues,
      draftUpdatedAt,
      changed: false,
      summary: null,
      messages: NO_MESSAGES,
      confirmations: [] as Confirmation[],
    };
  const before = day?.publishing?.rows.map(dayRowOf) ?? classes;
  const { differs, summary, messages } = await compare(dateKey, before, rows);
  const changed = !published || differs;
  return {
    ...about,
    valid,
    issues,
    draftUpdatedAt,
    changed,
    summary,
    messages,
    /** Each must be named in `confirmed` when this is published. */
    confirmations: changed ? confirmationsFor(dateKey, before, rows) : [],
  };
}

const versionSeen = (value: unknown) =>
  typeof value === 'number' ? { fromVersion: value } : {};
const answered = (value: unknown) => (Array.isArray(value) ? value : []);

/** Publish the date's draft. Refused while anything on it is an error. */
export async function publishDay(input: {
  dateKey: string;
  userId: string;
  /** The draft and the version the admin was looking at, when they said. */
  draftUpdatedAt?: unknown;
  fromVersion?: unknown;
  /** The rules of the preview's `confirmations` the admin said yes to. */
  confirmed?: unknown;
}): Promise<DayOutcome> {
  const { dateKey, userId } = input;
  const draft = await draftToPublish(dateKey, await findDay(dateKey));
  if (input.draftUpdatedAt && input.draftUpdatedAt !== draft.draftUpdatedAt)
    throw draftMovedOn();
  if (!draft.valid)
    throw new DayError(400, 'Some classes still have to be fixed.', {
      code: 'DRAFT_HAS_ERRORS',
      issues: draft.issues,
    });
  return replaceDay(dateKey, {
    action: 'publish',
    source: draft.source,
    rows: draft.rows,
    userId,
    draftUpdatedAt: draft.draftUpdatedAt,
    confirmed: answered(input.confirmed),
    ...versionSeen(input.fromVersion),
  });
}

/** Publish an earlier version's classes again. A draft that is waiting stays. */
export async function restoreDay(input: {
  dateKey: string;
  userId: string;
  version: unknown;
  fromVersion?: unknown;
  confirmed?: unknown;
}): Promise<DayOutcome> {
  const { dateKey, userId } = input;
  const { version, source, rows } = await versionToRestore(
    dateKey,
    input.version,
  );
  return replaceDay(dateKey, {
    action: 'restore',
    restoredFrom: version,
    source,
    rows,
    userId,
    confirmed: answered(input.confirmed),
    ...versionSeen(input.fromVersion),
  });
}

/**
 * Clear Day: publish the date with no classes, so that the weekly timetable
 * does not come back for it. Nobody is told; that is what it is for. Restoring
 * the version before undoes it.
 */
export async function clearDay(
  dateKey: string,
  userId: string,
): Promise<DayOutcome> {
  return replaceDay(dateKey, {
    action: 'clear',
    source: { type: 'manual' },
    rows: [],
    userId,
  });
}

/**
 * Withdraw a date: its daily classes are switched off and the weekly timetable
 * applies again. Every batch and teacher with a class in any version since the
 * date went live was told about it, also if a later version left them out, so
 * each of them is told now. A draft that is waiting stays.
 */
export async function unpublishDay(input: {
  dateKey: string;
  userId: string;
  /** The version the admin was looking at, when they said. */
  fromVersion?: unknown;
}): Promise<DayOutcome> {
  const { dateKey, userId } = input;
  const scope = requireTenantScope('schedule day');
  const { fromVersion } = versionSeen(input.fromVersion);

  const outcome = await inTransaction(async (session): Promise<DayOutcome> => {
    const { day, classes, published, version } = await standingOf(
      dateKey,
      session,
    );
    if (!published && !classes.length)
      throw new DayError(409, 'This date is not published.', {
        code: 'NOT_PUBLISHED',
      });
    if (fromVersion !== undefined && fromVersion !== version)
      throw dayMovedOn();

    const versions = await ScheduleDayVersion.find({
      ...scope,
      dateKey,
      version: { $gte: day?.firstVersion ?? 1 },
    })
      .session(session ?? null)
      .lean();
    const rows = (versions as unknown as { rows: unknown[] }[]).flatMap(
      (entry) => entry.rows.map(dayRowOf),
    );
    const people = await peopleOf([...rows, ...classes]);

    // Cut off after this, the date is still published: sent again, it finishes.
    await writeRows(dateKey, classes, [], people, userId, session);
    const summary = { added: 0, changed: 0, removed: classes.length };
    await saveVersion(
      dateKey,
      version + 1,
      {
        rows: [],
        action: 'unpublish',
        source: { type: 'manual' },
        summary,
        publishedAt: new Date(),
        publishedBy: userId,
      },
      { session },
    );
    return {
      changed: true,
      version: version + 1,
      firstPublish: false,
      summary: { ...summary, unchanged: 0 },
      messages: withdrawnMessages({ dateKey, rows, people }),
    };
  });
  announce(dateKey, 'unpublish', userId, outcome);
  return outcome;
}

/**
 * Run the write of one class, and keep each date it touches as a new version,
 * telling the people whose classes changed. A dated class saved on a date that
 * was never published publishes it: the date has a daily schedule from then on,
 * as it always had once a dated class was added.
 *
 * `write` may run twice (a transaction that met another is tried again).
 */
export async function recordingEdits<T>(
  dateKeys: (string | null | undefined)[],
  userId: string,
  write: (session?: ClientSession) => Promise<T>,
): Promise<T> {
  const dates = Array.from(
    new Set(dateKeys.filter((dateKey): dateKey is string => !!dateKey)),
  );
  if (!dates.length) return write();

  const { result, outcomes } = await inTransaction(async (session) => {
    const standing = [];
    for (const dateKey of dates)
      standing.push({ dateKey, ...(await standingOf(dateKey, session)) });
    const written = await write(session);

    const done: { dateKey: string; outcome: DayOutcome }[] = [];
    for (const { dateKey, classes, published, version } of standing) {
      const after = (await classesOf(dateKey, session)).map(dayRowOf);
      const { differs, summary, messages } = await compare(
        dateKey,
        classes.map(dayRowOf),
        after,
      );
      if (!differs) continue;
      await saveVersion(
        dateKey,
        version + 1,
        {
          rows: after,
          action: 'edit',
          source: { type: 'manual' },
          summary: {
            added: summary.added,
            changed: summary.changed,
            removed: summary.removed,
          },
          publishedAt: new Date(),
          publishedBy: userId,
        },
        { session, first: !published },
      );
      done.push({
        dateKey,
        outcome: {
          changed: true,
          version: version + 1,
          firstPublish: !published,
          summary,
          messages,
        },
      });
    }
    return { result: written, outcomes: done };
  });
  for (const { dateKey, outcome } of outcomes)
    announce(dateKey, 'edit', userId, outcome);
  return result;
}

/** A date's versions, newest first, without their rows. */
export async function listVersions(dateKey: string) {
  const found = await ScheduleDayVersion.find({
    ...requireTenantScope('schedule day versions'),
    dateKey,
  })
    .sort({ version: -1 })
    .lean();
  const versions = found as unknown as {
    version: number;
    action: DayAction;
    restoredFrom?: number;
    source: IDaySource;
    summary: IChangeSummary;
    rows: unknown[];
    publishedAt: Date;
    publishedBy?: unknown;
  }[];
  const nameOf = await namesOf(versions.map((entry) => entry.publishedBy));
  return versions.map((entry) => ({
    version: entry.version,
    action: entry.action,
    restoredFrom: entry.restoredFrom ?? null,
    source: entry.source,
    summary: entry.summary,
    classes: entry.rows.length,
    publishedAt: stamp(entry.publishedAt),
    publishedBy: nameOf(entry.publishedBy),
  }));
}
