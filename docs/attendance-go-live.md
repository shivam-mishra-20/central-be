# Four punches a day: go-live runbook

From Monday 21 December 2026 teachers punch four times a day: in, lunch start,
lunch end, out. Lunch can be at any time and is up to 60 minutes. Each day at
4:00 PM the server fetches the punches, and at 4:30 PM it tells each teacher
their own status and tells 1002 and 1012 everyone's.

The code is in three repositories: central-be, abhigyan-gurukul-main and
abhigyan-gurukul-app. **Deploying it changes nothing by itself.** The rule starts
when the setup script has written the institute's settings (step 2), and from
the date in them. Days before that date keep their first punch as in and their
last as out.

Deploying `main` also ships the schedule import if that is not live yet. It has
its own steps, some of them before the deploy: see `schedule-go-live.md`.

---

## 1. Before Monday

1. **Back up production**, as in step 1 of `schedule-go-live.md`.
2. **Ask eTimeOffice how long a punch takes to reach their server.** Nothing in
   the code or the data says. If it can take longer than a few minutes, punches
   made just before 4:00 PM will be missing from the 4:30 PM notifications.
3. **Tell the teachers** to punch four times. Someone who forgets the two lunch
   punches is marked "No lunch punches", not late.

## 2. Write the settings

Run this from `central-be`, before the deploy. The server that is live now does
not read these settings. The first command writes nothing.

```powershell
cd C:\Users\chand\Abhigyan-Gurukul-Workspace\central-be
$env:PROD_MONGO_URI = "<production connection string>/abhigyangurukul?<options>"

npm run attendance:policy-seed -- --database abhigyangurukul --uri-env PROD_MONGO_URI --build-indexes
```

Check what it prints before going on:

- **Who gets everyone's day.** It must say Shivam Mishra for 1002 and Abhigyan
  Gautam for 1012. The script stops if either code belongs to nobody or to more
  than one member of staff.
- **Teachers without an employee code**, and **codes that several teachers
  share**. Their punches cannot be told apart until the codes are corrected
  under Manage Users.

Then write the settings and the indexes:

```powershell
npm run attendance:policy-seed -- --database abhigyangurukul --uri-env PROD_MONGO_URI --build-indexes --apply --production
```

Running it again writes nothing. Later changes are made on the admin page:
Attendance → Teacher punches → Settings.

## 3. Deploy

In this order:

1. **central-be.** Push `main`. In the logs, look for
   `[TeacherAttendanceCron] Daily fetch and notifications scheduled`.
2. **abhigyan-gurukul-main.** Push `main`.
3. **abhigyan-gurukul-app.** It needs a new store build; nothing goes over the
   air. Installed copies still get the notifications. They cannot show the lunch
   punches or everyone's day, so until the new app is out 1002 and 1012 can read
   the summary in the notification, and an admin can open the day on the site.

There are no new environment variables.

Deploy before 4:00 PM on Monday 21 December to have the first notifications that
day. If it is later, nothing is lost: deploy, then open Attendance, choose the
date and press Fetch. The punches are still on the machine's server and are
worked out again.

## 4. Check on the first day

| When | Where | What to see |
| --- | --- | --- |
| After the deploy | Attendance → Teacher punches → Settings | Four punches from 21 December, lunch 60 minutes, 4:00 PM and 4:30 PM |
| After 11:40 AM (the first fetch of the day) | Teacher punches → Days | Each teacher's In, and Late against their shift or first class |
| After 4:00 PM | Teacher punches → Days | "Punches last fetched" says 4:00 PM or a little later |
| After 4:30 PM | Teacher punches → Daily report | Today's run says "Sent", with how many were told |
| After 4:30 PM | A teacher's phone | Only their own day |
| After 4:30 PM | The phones of 1002 and 1012 | Everyone's day |

If the fetch fails it is tried again at 4:05, 4:10, 4:15 and 4:20. If all of them
fail, only 1002 and 1012 are told, and the Daily report says why.

## 5. Day to day

- **A missing or wrong punch:** Teacher punches → Days → the pencil. Add a punch
  or ignore one, with a reason. The machine's own punches are never changed.
- **A teacher who should have no lunch limit:** switch off their Lunch rule in
  Settings.
- **Sundays, holidays and approved leave** are not counted as absent. No
  notifications go out on a day off.

## 6. Undo

- **Stop it from a date on:** Settings → two punches a day, from that date. The
  days already counted stay as they are.
- **Before the first day, take it back completely:**

  ```powershell
  mongosh "$env:PROD_MONGO_URI" --quiet --eval "db.appsettings.deleteOne({ key: 'attendance.policy' })"
  ```

- **Going back to the old server code** is safe: it ignores the new settings and
  collections. It reads the second punch as out again, though, so a day fetched
  while it runs has to be fetched once more after the new code is back.
