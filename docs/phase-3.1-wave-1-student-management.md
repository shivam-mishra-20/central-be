# Phase 3.1, Wave 1 — student management on the SaaS runtime

Branch `feat/phase-3.1-wave-1`, 2026-12-10, on top of Phase 2.1 (`adf86ad`).
Applies to the **SaaS runtime only** (`SERVICE_REALM=platform`, served at
`/platform-api/*`). `/api` (Abhigyan Gurukul) behaves exactly as before:
`safety:student-baseline` replays 118 answers recorded on the code before this
work.

## What changed

| Task | Before | After |
| --- | --- | --- |
| T-2 Codes | One institute's `S-101` blocked every other institute's | Unique within an institute, **once MG-1 and MG-2 below have run**. Until then, 400 `CODE_TAKEN` instead of a 500 |
| T-3 Emails | "Email already in use" revealed accounts at other institutes | The same words whoever holds it, `code: EMAIL_UNAVAILABLE`. After 30 refused emails or codes in 15 minutes a user gets 429 |
| T-4 Fields | Push token, reset and invitation hashes, Firebase id and token version were sent with accounts | Left out. `/teacher/students` and similar return at most 200 at a time |
| T-5 Teachers | Every teacher could delete and import students and manage teachers | Not in institutes created from now on. Roster and results under `/teacher/*` also need `students.read` / `results.read`. New permission `students.export`, administrators only |
| T-6 Classes | Only 7–12 | The institute's own classes; 7–12 when it has configured none |
| T-9 Batches | A rename left its students and their work on the old name; a batch in use could be deleted | A rename moves all 17 fields that name the batch, in one transaction. Deleting a batch with students: 409 `BATCH_IN_USE` |
| T-21 Admissions | On for everyone | `/api/admissions` and `/api/agts` need the `admissions` module, which no plan includes: 403 `MODULE_NOT_ENABLED` |

A numbered class is stored on a student as `Class 10`, any other by its **key**
(`dropper`), because exams, homework and timetables are matched by that key. A
screen that prints the stored value shows the key until it looks up the label.

| Variable | Default | Effect |
| --- | --- | --- |
| `ACCOUNT_KEY_PROBE_MAX` | 30 | Refused emails or codes per user before 429 |
| `ACCOUNT_KEY_PROBE_WINDOW_MS` | 900000 | The window they are counted in |

## Runbook

Deploying the code changes no data and builds no code index. Each step below is
separate, needs its own approval, and is run from a shell whose
`PLATFORM_MONGODB_URI` is the platform database. The scripts refuse the existing
system's database and refuse to connect unless its name is typed.

### MG-1 and MG-2 — codes per institute

Deploy first: older code declares the old index and would rebuild it at its next
start.

```bash
R="npx ts-node --transpile-only scripts/student-code-index.ts"
$R --check       --database <name>   # read-only
$R --build       --database <name>   # MG-1
$R --drop-global --database <name>   # MG-2
```

1. Take a backup and verify it (`docs/backup-and-restore.md`).
2. `--check`. Go on only if *codes repeated in an org* is `{}` and *orgId stored as*
   names one type. Accounts with no organization count as one group.
3. `--build`, then `--check` again: the new index is *present, unique*.
4. `--drop-global`. It refuses if step 3 is not in place.

**Undo.** After MG-1, drop `orgId_1_empCode_1`. After MG-2, re-create `empCode_1`
(`{ empCode: 1 }`, unique, sparse) — possible **only until two institutes first
share a code**. After that there is no way back.

A new, empty platform database has no code index at all: run `--build` on it
before its first institute.

### MG-6 — `students.export`

Nothing to run. One thing to check: a custom role that lists every *other*
permission used to make its holder a full administrator and will not until
`students.export` is added. The report below lists such roles.

### MG-7 — teachers of existing institutes

```bash
T="npx ts-node --transpile-only scripts/teacher-defaults.ts --database <name>"
$T                          # read-only: institutes still on the old list, and how many teachers
$T --org <slug> --apply     # one institute, after its administrator has been told
$T --org <slug> --revert    # give it back
```

Servers notice within 15 seconds. Custom roles are never changed.

### Turning admissions on for an institute

Add the `admissions` add-on to its subscription in the console.

## Verification

```bash
npm run safety:student-rules      # 43 checks (and Wave 2's), no database; also in safety:all
npm run safety:student-wave1      # 139 checks, several institutes over HTTP
npm run safety:student-baseline   # 118 recorded answers of the existing system
```

The last two need `TEST_MONGO_URI`: a local MongoDB replica set, database `test`.
They refuse anything else and read no value from `.env`.

## Rollback

Revert the branch; no data has to change first. After MG-2, know that the older
code checks codes across all institutes again and tries to rebuild `empCode_1` at
start, which succeeds only if no two institutes share a code yet.

## Known limits

- Study material and courses take the first number in a class name as the class.
  A class keyed `jee-2yr` is treated as class 2 there. Use keys without digits
  until that is fixed.
- Editing a student whose class gained a batch after they joined is refused until
  the edit also gives them a batch. Both realms, not new. `PATCH /api/students/:id`
  (Wave 2) does not have this problem.
- `GET /api/users` still has no limit: it returns a bare list, and cutting it short
  would hide people silently. [`GET /api/students`](phase-3.1-wave-2-student-api.md)
  has pages.
- Saving an institute's whole configuration from the console can still drop a batch
  that has students.
- Deleting a batch checks for students, not for timetable entries or homework.
