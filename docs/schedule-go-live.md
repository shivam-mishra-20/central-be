# Daily schedule import: go-live runbook

The daily Excel schedule import (phases 1–6 and the final phase) is merged into
`main` in all five repositories, locally. Nothing is pushed or deployed. This is
the order to take it live in, with the exact commands. Every `npm run` command
below exists in the `package.json` of the repository it is run in; the data
scripts are in **central-be** and are run from that folder.

What goes live, in one paragraph: admins import the daily sheet in
client-platform-web (App Management → Schedule), review it, and publish it. A
published date shows its own classes everywhere; any other date shows the weekly
timetable. Publishing tells everyone with a class that day; publishing again
tells only the people whose classes changed; **Unpublish this date** tells
everyone who was told that the schedule was withdrawn, and the weekly timetable
shows on the date again.

---

## 0. Before you start

### Pushing `main` deploys more than the schedule import

Each repository's local `main` already held your own unpushed work before this
project started. Pushing `main` deploys that too. Decide about it first.

| Repository | Unpushed commits on `main` that are not the schedule import |
| --- | --- |
| central-be | 4: SaaS session policy and tenant context, student management waves 1–2, an API baseline refresh (`adf86ad`, `54e0a0d`, `7d69efb`, `813b411`) |
| client-platform-web | 9: admin login, dual DB, registration fixes, Cashfree online payments, schedule rooms, a vendor sync (`08453f9` … `99151e2`) |
| client-platform-app | 6: mobile answer persistence, design templates, AI learning screens, a vendor sync (`91a4912` … `458cb50`) |
| abhigyan-gurukul-app | 2: **the Expo SDK 58 upgrade** and a .gitignore change (`ceeb8e2`, `c8d1594`) |
| abhigyan-gurukul-main | none |

`git log --oneline origin/main..main` in each folder lists them, together with
the schedule-import commits.

### Tools and the connection string

- Node and npm, with `npm ci` done in central-be.
- `mongosh`, for the index commands (not an npm script).
- Optional: MongoDB Database Tools, if you back up with `mongodump`.

Open PowerShell in `central-be` and put the production connection string in this
window only, never in a file. It must end in `/abhigyangurukul`.

```powershell
cd C:\Users\chand\Abhigyan-Gurukul-Workspace\central-be
$env:PROD_MONGO_URI = "<production connection string>/abhigyangurukul?<options>"
```

The data scripts read it with `--uri-env PROD_MONGO_URI`, so a `MONGO_URI` in
`.env` (your local database) is never used by mistake. Each script also needs
`--database abhigyangurukul` typed out, and refuses to write to it without
`--production`.

Every data script is a **dry run unless given `--apply`**. Run the dry run, read
it, and only then run the same command with `--apply --production`.

---

## 1. Back up production

Pick one, and do not go on until it has finished.

- **Atlas snapshot**: Atlas → the cluster → Backup → *Take Snapshot Now*. Wait
  until it shows as completed.
- **The repository's backup script** (read-only; one EJSON file per collection
  and a manifest with counts and checksums). It reads `MONGO_URI`, so set it in
  this window first:

  ```powershell
  $env:MONGO_URI = $env:PROD_MONGO_URI
  npm run safety:backup -- --out backups/2026-12-schedule-go-live
  Remove-Item Env:MONGO_URI
  ```

  `backups/` is git-ignored. `npm run safety:verify` checks a restore against
  the manifest, if you ever restore.
- **mongodump**: `mongodump --uri "$env:PROD_MONGO_URI" --out backups\2026-12-schedule-go-live`

---

## 2. Data, before the deploy

The production code that is live now keeps working through all of this: every
step only adds fields, documents or names.

### 2.1 dateKey backfill

Gives every daily class its IST date (`dateKey`). Rows whose `date` is not at
00:00 UTC are listed for you to decide and are not changed.

```powershell
npm run schedule:datekey-backfill -- --database abhigyangurukul --uri-env PROD_MONGO_URI
npm run schedule:datekey-backfill -- --database abhigyangurukul --uri-env PROD_MONGO_URI --build-index --apply --production
```

`--build-index` also creates `{ orgId: 1, dateKey: 1, isActive: 1 }`; this
database does not build indexes when the server starts.

### 2.2 Published-day backfill

Records every date that already has daily classes as published, version 1, so
every date shows its versions. Nobody is notified and no class changes. Run it
after 2.1.

```powershell
npm run schedule:days-backfill -- --database abhigyangurukul --uri-env PROD_MONGO_URI
npm run schedule:days-backfill -- --database abhigyangurukul --uri-env PROD_MONGO_URI --build-indexes --apply --production
```

(The flag is `--build-indexes` here and `--build-index` in 2.1.) Until this has
run, a date with daily classes and no published record still counts as
published, so it is not urgent, but run it now so that unpublishing and the
version history work the same on old dates as on new ones.

### 2.3 Rooms

In client-platform-web: App Management → Schedule → **Manage Rooms** (already in
production). Make sure there are switched-on rooms named exactly:

`P1`, `P2`, `P3`, `P4`, `P5`, `P6`, `P7`, `staff room-P`

Add the missing ones. They take new numbers (12 and up); rooms 1–11 keep their
numbers, so no existing class moves. A plain number in the sheet (`1`, `3`, `8`,
`9`, `11`) is the room with that number. Do this before 2.4, which needs them.

### 2.4 Short names (aliases)

Teaches the timetable the sheet's labels (`10th adv(GSEB)`, `Govind sir`, `P2`,
`Bio`). A label gets a short name only when exactly one batch, teacher, room or
subject fits it. It only adds short names.

```powershell
npm run schedule:seed-aliases -- --database abhigyangurukul --uri-env PROD_MONGO_URI
npm run schedule:seed-aliases -- --database abhigyangurukul --uri-env PROD_MONGO_URI --apply --production
```

**Keep the list it prints of labels left for you to map.** You map them by hand
in 4.4, after the new web is live.

### 2.5 Link classes to their teachers' accounts

Since the new code, a teacher sees only the classes that carry their account
id. Classes that only name the teacher disappear from that teacher's view until
linked. **Run this before deploying central-be.**

```powershell
npm run schedule:teacher-ids -- --database abhigyangurukul --uri-env PROD_MONGO_URI
npm run schedule:teacher-ids -- --database abhigyangurukul --uri-env PROD_MONGO_URI --apply --production
```

A name it cannot link (no teacher, or two with that name) is listed; link those
by choosing the teacher again on the class in App Management → Schedule after
the deploy. With `--apply` it prints every class it changed, with the value
before.

### 2.6 Advanced and Basic batches (optional)

Folds the old "Advanced" and "Basic" batches into "Advanced/Basic": students and
classes move over, then the two old batches are deleted. Creating a new batch
called "Advanced" or "Basic" is refused from now on ("Use the existing
Advanced/Basic batch.").

```powershell
npm run batches:merge-advanced-basic -- --database abhigyangurukul --uri-env PROD_MONGO_URI
npm run batches:merge-advanced-basic -- --database abhigyangurukul --uri-env PROD_MONGO_URI --apply --production
```

**Save the dry run's output.** It is the only undo: it lists each batch it
deletes, with its classes and how many students and classes move.

### 2.7 Drop the dead index

No code uses it.

```powershell
mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.schedules.getIndexes().map(i => i.name)"
mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.schedules.dropIndex('instructor_1_dayOfWeek_1')"
```

### 2.8 Optional indexes

The code already refuses a short name that means two things (409). These indexes
make that hold even when two admins save at the same moment, and speed up a
co-teacher's timetable. This database does not build them itself. Run after
2.4; a "duplicate key" error means a short name is used twice; fix it in the
web, then run the command again.

```powershell
mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.batches.createIndex({ orgId: 1, aliases: 1 }, { unique: true, partialFilterExpression: { aliases: { `$type: 'string' } } })"
mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.teacherprofiles.createIndex({ orgId: 1, teacherId: 1 }, { unique: true })"
mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.teacherprofiles.createIndex({ orgId: 1, aliases: 1 }, { unique: true, partialFilterExpression: { aliases: { `$type: 'string' } } })"
mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.schedules.createIndex({ 'coTeachers.teacherId': 1, dayOfWeek: 1 })"
```

(The backtick before `$type` stops PowerShell from reading it as a variable.)

---

## 3. Environment variables

| Where | Variable | Value |
| --- | --- | --- |
| central-be (Railway) | none new | Leave `SCHEDULE_BLOCK_ROOM_DOUBLE_BOOKING` and `SCHEDULE_BLOCK_TEACHER_DOUBLE_BOOKING` unset (both default to on, as before). |
| client-platform-web | none new | |
| abhigyan-gurukul-main (Vercel) | `VITE_CLIENT_PLATFORM_WEB_URL` | client-platform-web's production address. Railway → central-be → Variables → `CORS_ORIGIN` lists it among the allowed origins; copy that origin, for example `https://<web host>`, with no path. Vite writes it into the build, so set it **before** the main site is built (4.5). Without it, admins who open the old Time Table Manager address see a "moved" notice with no link. |
| abhigyan-gurukul-app (EAS) | `EXPO_PUBLIC_API_URL` | Already in `eas.json` for the **production** profile (the production API). The preview and development profiles no longer carry it: a preview build needs a test server's address (an EAS environment variable for that profile, or a line in its `env`), or it stops while bundling with `[api address] EXPO_PUBLIC_API_URL is not set`. A preview or development build that names the production API is refused. A local `expo export` takes it from `.env`. |
| client-platform-app | none new | `EXPO_PUBLIC_API_BASE_URL` as before. |

---

## 4. Deploy, in this order

### 4.1 central-be

Push `main` (`git push origin main` in central-be). Railway builds it
(`nixpacks.toml`) and deploys it. Then:

- `https://<api host>/api/health` answers 200;
- the Railway logs show no errors on start.

The old client-platform-web cannot save an import against the new API (its
`/schedule/bulk` is gone), so do 4.3 straight after this.

### 4.2 dateKey backfill, once more

Classes saved by the old clients between 2.1 and the deploy have no `dateKey`.

```powershell
npm run schedule:datekey-backfill -- --database abhigyangurukul --uri-env PROD_MONGO_URI
```

If it lists anything, run it again with `--apply --production`.

### 4.3 client-platform-web

Push `main`. Its host builds and deploys it. Sign in as an admin and open App
Management → Schedule: the page loads, the date bar shows "Published" or "Not
published", and **Import** opens.

### 4.4 Map the leftover labels by hand

From the list 2.4 printed:

- batches: App Management → Batch Management → the batch → short names;
- teachers: App Management → Schedule → Teacher Names → short names, and each
  teacher's **default subject** (a class whose cell names no subject gets it);
- rooms: App Management → Schedule → Manage Rooms → short names.

Then run the alias seed's dry run again; it should have nothing left that you
care about.

### 4.5 Main site (abhigyan-gurukul-main)

Set `VITE_CLIENT_PLATFORM_WEB_URL` in Vercel (Production), then push `main`;
Vercel builds it (`vercel.json`). Check that the timetable shows a published
date's classes, and that the old Time Table Manager address points admins to
App Management.

### 4.6 The apps: store builds, nothing over the air

Neither app has `expo-updates`, so no change can go over the air: each needs a
new store build. Installed copies keep working against the new server in the
meantime, without the new labels.

- **abhigyan-gurukul-app**: needs a store build anyway for the Expo SDK 58
  upgrade. It also carries the API address from the environment, the
  `App-Logo.png` file-name fix (a Linux build could not find the icon before),
  and the timetable changes. Run `npm run verify` first, then
  `eas build --profile production --platform android` (and `ios`), and submit.
- **client-platform-app**: a new store build through the usual organization app
  build. Its changes are screens only (IST dates, the published day, notes,
  co-teachers, the parent's timetable).

---

## 5. Smoke test, per role

Publishing sends real notifications to every batch and teacher with a class on
the date. Test with your own accounts only:

1. In Batch Management, add a batch **Smoke Test** to one class.
2. Make one test teacher account, and one test student in Smoke Test.
3. Pick a date **more than 7 days ahead**, so no real class is on it.
4. Make a sheet with that date in its header row and one row: `Smoke Test`, with
   `<test teacher's name> P1` under 4:30–5:30 PM.

Expected notifications at each step (the same steps run in the in-memory check
`npm run safety:schedule-day-lifecycle`, which prints who is told what):

| Step | Who is told | Title |
| --- | --- | --- |
| Import, review, save the draft | nobody | |
| First publish | everyone with a class that day: the batch and the teacher | `Schedule for <Wed 16 Dec>`, with their classes |
| Publish again after a change | only the people whose classes changed | `Schedule updated: <Wed 16 Dec>`, what changed |
| Unpublish | everyone told about the date since it went live | `Schedule withdrawn: <Wed 16 Dec>`: "The schedule for <Wed 16 Dec> was withdrawn." |
| Publish once more after that | as a first publish: everyone with a class | `Schedule for <Wed 16 Dec>` |

**Admin** (client-platform-web → App Management → Schedule):

1. **Import** the sheet for the date. The review shows one class, no errors.
2. **Publish.** The admin is asked to tick "… is more than 7 days ahead" before
   Publish can be pressed (a date that is over asks the same way). The toast
   says 1 batch and 1 teacher notified. The bar says "Published v1".
3. **Republish**: import again with the room changed to `P2` (or open the draft
   and change it), publish. The preview names only Smoke Test and the test
   teacher; the bar says "Published v2".
4. **Unpublish this date** (on the date bar) → confirm. The toast says "1 class
   switched off. 1 batch and 1 teacher notified." The bar says "Unpublished";
   **Versions** lists "Unpublished" on top ("Weekly timetable shown", no
   Restore), then the two published versions, each with Restore.
5. Add a class by hand that puts the test teacher in one room with batches of two
   different classes at the same time: the form asks "Combined across classes …
   Save it anyway?" instead of refusing. Delete it afterwards.
6. Daily Working Hours report (main site, teacher insights): a class with a
   co-teacher counts in full for both, and the co-taught hours show separately
   and in the export.

**Teacher** (test teacher, on the main site's timetable, abhigyan-gurukul-app and
client-platform-app): after step 2 the class shows on the date with room P1;
after step 3 it shows P2 and "Updated at …"; three notifications arrive
(publish, updated, withdrawn); after step 4 the date shows the weekly timetable.

**Student** (test student, same places): the same as the teacher, through the
Smoke Test batch.

**Parent**: client-platform-app only (`/api/parent/wards/:studentId/schedule`), with a
parent account linked to the test student. The `parent` role needs an
organization; on Abhigyan's existing setup parents sign in with the student's
login, so there this is the student check.

Afterwards delete the test batch and accounts if you do not want them.

---

## 6. Rollback

**What to redeploy.** central-be and client-platform-web together: the new web
needs the new API's `/schedule/days` routes, and the old web needs the
`/schedule/bulk` route the new API removed.

- central-be: Railway → central-be → Deployments → the deployment before →
  Redeploy.
- client-platform-web: promote its previous deployment on its host.
- Main site: Vercel → Deployments → the previous one → Promote to Production.
- Apps: a store build cannot be taken back. New app builds read an older server
  correctly, so they can stay.

**Data: nothing has to be undone.** Every new field is something the old code
does not read, and every value the old code does read is still written:

- `schedules.dateKey`: an extra field. The old code reads `date`, which every
  save still sets.
- `scheduledays` and `scheduledayversions`: new collections the old code never
  opens. Their `status: 'unpublished'` and `firstVersion` live only there.
- Classes switched off by Unpublish or Clear Day are `isActive: false`, which
  the old code hides too, so an unpublished date shows the weekly timetable
  under the old code as well. Published daily classes stay visible through
  `date`.
- `aliases` (batches, subjects, the rooms list), `teacherprofiles`,
  `coTeachers`, `notes`, `source`, `sourceCell` and `type: 'exam'` on classes:
  ignored by the old code; its updates use `$set`, so they stay for the next
  deploy.
- Teacher ids written by 2.5: the old code reads the name as before.

Two things a redeploy does not undo:

- The Advanced/Basic merge (2.6), if run: its dry-run output is the undo.
- Classes saved **without a room** under the new code: the old API refused
  those, and old screens show them without a room. Count them before rolling
  back: `mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.schedules.countDocuments({ isActive: true, roomNumber: null })"`.

Each data script's own undo, if you ever want it, is in the comment at the top
of the script (`scripts/schedule-*.ts`, `scripts/seed-schedule-aliases.ts`,
`scripts/merge-advanced-basic-batches.ts`).

---

## 7. After go-live

- Once 2.2 has run with `--apply`, the transitional rule in
  `src/services/schedule/classesForDate.ts` (daily classes without a published
  record count as published) can be removed in a later change.
- `npm run safety:schedule-day-lifecycle` replays a whole date (import, the two
  5:30 PM clashes, publish, a room change, republish, unpublish, publish again)
  in memory and prints who is told what. Run it after any change to publishing.
