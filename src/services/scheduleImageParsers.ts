/**
 * Deterministic parsers for the schedule-image import.
 *
 * These were module-local functions inside `routes/api/scheduleRoutes.ts`. They
 * are the half of the extraction pipeline that is NOT the model: the vision
 * model only transcribes printed text verbatim, and everything here turns that
 * text into schedule fields. That split is deliberate and load-bearing — see
 * the prompt comment in scheduleRoutes.ts for the measured reason the model is
 * never asked to normalize anything itself.
 *
 * They live here so they can be exercised directly by
 * `src/scripts/verify_schedule_parsers.ts` without booting Express, Mongo,
 * Firebase and the AI stack. Every rule below silently decides whether a real
 * class survives into the admin's review screen, so they need to be testable.
 */

import {
  looksLikeRoom,
  matchRoomName,
  matchRoomText,
  type RoomEntry,
} from './schedule/sheetLabels';

export const CELL_NOTE_KEYWORDS: RegExp[] = [
  /extra\s*-?\s*class/i,
  /make\s*-?\s*up/i,
  /doubt\s*-?\s*class/i,
  /revision\s*-?\s*class/i,
  /special\s*-?\s*class/i,
  /demo\s*-?\s*class/i,
];

const HONORIFIC_RE = /\b(sir|ma'?am|madam|miss|mr|mrs|ms)\b/i;

export function normalizeForMatch(s: string): string {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function titleCase(s: string): string {
  return s.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

/** Exact → prefix → token-overlap match against a small candidate list (tens of items). */
export function matchBatchLabel(raw: string | undefined, candidates: string[]): { matched: string | null } {
  const needle = normalizeForMatch(raw || '');
  if (!needle) return { matched: null };

  for (const c of candidates) {
    if (normalizeForMatch(c) === needle) return { matched: c };
  }
  for (const c of candidates) {
    const cn = normalizeForMatch(c);
    if (cn.startsWith(needle) || needle.startsWith(cn)) return { matched: c };
  }
  const needleTokens = new Set(needle.split(' ').filter(Boolean));
  let best: { name: string; score: number } | null = null;
  for (const c of candidates) {
    const overlap = normalizeForMatch(c).split(' ').filter((t) => needleTokens.has(t)).length;
    if (overlap > 0 && (!best || overlap > best.score)) best = { name: c, score: overlap };
  }
  return { matched: best ? best.name : null };
}

// One printed name → one teacher: short name, full name, then a first name only
// one teacher has. Shared with the Excel import, so it lives with the other
// label matchers.
export { matchTeacherName } from './schedule/sheetLabels';

// Cell text follows "Teacher Name [note] Room", e.g. "Harsh sir 3",
// "Archit sir extra class 6", "Govind sir   P2", "Ayesha ma'am (staff room-P)"
// or "Nitesh sir (Vedant and Aranav B)   3". The room is the last thing in the
// cell, or the only thing in a bracket; other brackets and a small set of note
// keywords (extra class, makeup, …) are notes. This is a deterministic safety
// net: it runs regardless of whether the model itself split the cell cleanly,
// so a model that dumps the whole cell into "teacherName" still resolves.
//
// `rooms` is the institute's room list, so names and short names count ("P2",
// "Physics Lab") and a number is a room only when that room exists. A caller
// with no list passes a rule for plain numbers; the default is the original
// 1–11.
const DEFAULT_IS_ROOM = (n: number): boolean => n >= 1 && n <= 11;

export interface SplitCell {
  teacherName: string;
  roomNumber: number | null;
  note: string;
  /** The room as printed, when it names no room on the list ("P2"). */
  roomText?: string;
}

/** Digits stuck to the word before them are a room only after an honorific: "sir3", never "P2" or "Lab2". */
const ENDS_IN_HONORIFIC = /\b(?:sir|ma['’]?am|mam|madam|miss)$/i;

export function splitCellText(
  rawCellText: string,
  rooms: ((n: number) => boolean) | RoomEntry[] = DEFAULT_IS_ROOM,
): SplitCell {
  const roomOf = (label: string): number | null => {
    if (Array.isArray(rooms)) return matchRoomText(label, rooms);
    const digits = label.match(/^(?:(?:room|rm|r)\s*[-.:#]?\s*)?(\d{1,2})$/i);
    return digits && rooms(Number(digits[1])) ? Number(digits[1]) : null;
  };
  const tidy = (value: string): string =>
    value
      .replace(/\s+/g, ' ')
      .replace(/^[\s,\-–—]+|[\s,\-–—]+$/g, '')
      .trim();

  let text = String(rawCellText || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const notes: string[] = [];
  for (const kw of CELL_NOTE_KEYWORDS) {
    const m = text.match(kw);
    if (m) {
      notes.push(
        titleCase(
          m[0]
            .replace(/\s*-\s*/g, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
        ),
      );
      text = text.replace(kw, ' ').replace(/\s+/g, ' ').trim();
      break;
    }
  }

  let roomNumber: number | null = null;
  let roomText = '';

  // Brackets: a room ("(staff room-P)"), else a note ("(Jasmine)", "(1:30-3:30)").
  text = text.replace(/[([]([^()[\]]*)[)\]]?/g, (_whole, inner: string) => {
    const content = tidy(inner);
    if (!content) return ' ';
    const room = roomNumber === null ? roomOf(content) : null;
    if (room !== null) roomNumber = room;
    else if (!roomText && roomNumber === null && looksLikeRoom(content))
      roomText = content;
    else notes.push(content);
    return ' ';
  });
  let teacherName = tidy(text);

  // A room called by its name at the end of the cell: "… P2", "… Physics Lab".
  // Longest first, so "staff room P" is not read as a room called "P".
  if (roomNumber === null && Array.isArray(rooms)) {
    const words = [...teacherName.matchAll(/[^\s,\-–—]+/g)];
    for (const word of words.slice(-4)) {
      const from = word.index as number;
      const tail = teacherName.slice(from);
      const room = /^\d+$/.test(tail) ? null : matchRoomName(tail, rooms);
      if (room === null) continue;
      roomNumber = room;
      teacherName = tidy(teacherName.slice(0, from));
      break;
    }
  }

  // "Room 3", "R-3" written BEFORE or inside the name — a common layout that
  // the trailing rule below cannot see, which used to leave the literal word
  // "Room" inside the teacher name and break the match.
  if (roomNumber === null) {
    const labelled = teacherName.match(
      /\b(?:room|rm|r)\s*[-.:#]?\s*(\d{1,2})\b/i,
    );
    const room = labelled ? roomOf(labelled[0]) : null;
    if (labelled && room !== null) {
      roomNumber = room;
      teacherName = tidy(teacherName.replace(labelled[0], ' '));
    }
  }

  // A plain number at the end.
  if (roomNumber === null) {
    const trailing = teacherName.match(/^(.*?)([\s,\-–—]*)(\d{1,2})$/);
    if (trailing) {
      const [, before, gap, digits] = trailing;
      // "P2", "P 2", "P-2": a letter and a number are one room name, and no
      // room here is called that. It is NOT room 2.
      const code = teacherName.match(
        /(?:^|[\s,\-–—])([a-z]{1,2}[\s-]?\d{1,2})$/i,
      );
      const lettered =
        code !== null &&
        (gap ? /(?:^|\s)[a-z]$/i.test(before) : /[a-z]$/i.test(before));
      if (lettered) {
        if (!roomText) roomText = code[1];
        teacherName = tidy(
          teacherName.slice(0, teacherName.length - code[1].length),
        );
      } else if (!before || gap || ENDS_IN_HONORIFIC.test(before)) {
        const room = roomOf(digits);
        if (room !== null) {
          roomNumber = room;
          teacherName = tidy(before);
        }
      }
    }
  }

  return {
    teacherName,
    roomNumber,
    note: notes.join('; '),
    ...(roomNumber === null && roomText ? { roomText } : {}),
  };
}

export interface ParsedTimeRange {
  startTimeSlot: string;
  endTimeSlot: string;
  /**
   * True when the printed header carried no AM/PM and the 12-hour reading had
   * to be inferred. The caller flags the entry for review rather than
   * presenting an inferred time as if it were transcribed.
   */
  assumedMeridiem: boolean;
}

const MERIDIEM_RE = /^([ap])\.?\s*m\.?$/i;

function readMeridiem(token: string | undefined): 'AM' | 'PM' | null {
  if (!token) return null;
  const m = MERIDIEM_RE.exec(token.trim());
  if (!m) return null;
  return m[1].toLowerCase() === 'a' ? 'AM' : 'PM';
}

const to24 = (h: number, isPM: boolean) => (h === 12 ? (isPM ? 12 : 0) : isPM ? h + 12 : h);
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * Parse a verbatim column header like "4:30-5:30PM" into 24h start/end.
 *
 * The model is NEVER trusted to compute or normalize this itself (per the
 * anti-hallucination split) — it only transcribes the printed text, and this is
 * the one place that turns it into a time.
 *
 * ── Why this accepts more than it used to ───────────────────────────────────
 * The original required a colon in BOTH times AND a trailing AM/PM, which
 * rejected six of fourteen header formats that appear on real timetables:
 * "3:30-4:30", "15:30-16:30", "3:30PM-4:30PM", "3:30 to 4:30 PM", "3-4 PM",
 * "03:30-04:30 P.M.". A rejected header does not drop the class — it produces
 * an entry with EMPTY start/end, which then collides with every other
 * time-less entry in the same row under the caller's duplicate guard and
 * silently loses all but one of them. Widening the parser removes the cause
 * rather than the symptom.
 *
 * Returns null only when the label genuinely is not a time range.
 */
export function parseTimeRangeLabel(label: string): ParsedTimeRange | null {
  const m = String(label || '').match(
    /(\d{1,2})(?:[:.](\d{2}))?\s*([ap]\.?\s*m\.?)?\s*(?:-|–|—|to|until|till)\s*(\d{1,2})(?:[:.](\d{2}))?\s*([ap]\.?\s*m\.?)?/i,
  );
  if (!m) return null;

  const startHour = Number(m[1]);
  const startMin = m[2] === undefined ? 0 : Number(m[2]);
  const endHour = Number(m[4]);
  const endMin = m[5] === undefined ? 0 : Number(m[5]);
  if (startMin > 59 || endMin > 59) return null;

  const startMer = readMeridiem(m[3]);
  // "3:30 PM - 4:30" reads as PM on both ends; a lone trailing meridiem
  // ("3:30-4:30 PM") applies to the end and the start is inferred below.
  const endMer = readMeridiem(m[6]) || (readMeridiem(m[3]) && m[6] === undefined ? startMer : null);

  // ── 24-hour clock ────────────────────────────────────────────────────────
  // No meridiem anywhere and an hour above 12 can only be a 24h label.
  if (!startMer && !endMer && (startHour > 12 || endHour > 12)) {
    if (startHour > 23 || endHour > 23) return null;
    const startTotal = startHour * 60 + startMin;
    const endTotal = endHour * 60 + endMin;
    if (endTotal <= startTotal || endTotal - startTotal > 180) return null;
    return {
      startTimeSlot: `${pad2(startHour)}:${pad2(startMin)}`,
      endTimeSlot: `${pad2(endHour)}:${pad2(endMin)}`,
      assumedMeridiem: false,
    };
  }

  if (startHour < 1 || startHour > 12 || endHour < 1 || endHour > 12) return null;

  // ── Both ends carry a meridiem ───────────────────────────────────────────
  if (startMer && endMer) {
    const s = to24(startHour, startMer === 'PM') * 60 + startMin;
    const e = to24(endHour, endMer === 'PM') * 60 + endMin;
    if (e <= s || e - s > 180) return null;
    return {
      startTimeSlot: `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`,
      endTimeSlot: `${pad2(Math.floor(e / 60))}:${pad2(e % 60)}`,
      assumedMeridiem: false,
    };
  }

  // ── One meridiem: infer the other by picking the shortest positive span ──
  // Handles ranges that cross noon, e.g. "11:30-12:30PM" = 11:30 AM to 12:30 PM.
  const known = endMer || startMer;
  if (known) {
    const anchorIsEnd = Boolean(endMer);
    const anchorTotal = anchorIsEnd
      ? to24(endHour, known === 'PM') * 60 + endMin
      : to24(startHour, known === 'PM') * 60 + startMin;

    const otherHour = anchorIsEnd ? startHour : endHour;
    const otherMin = anchorIsEnd ? startMin : endMin;
    const options = [false, true]
      .map((isPM) => {
        const total = to24(otherHour, isPM) * 60 + otherMin;
        return { total, duration: anchorIsEnd ? anchorTotal - total : total - anchorTotal };
      })
      .filter((c) => c.duration > 0 && c.duration <= 180)
      .sort((a, b) => a.duration - b.duration);
    if (!options.length) return null;

    const s = anchorIsEnd ? options[0].total : anchorTotal;
    const e = anchorIsEnd ? anchorTotal : options[0].total;
    return {
      startTimeSlot: `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`,
      endTimeSlot: `${pad2(Math.floor(e / 60))}:${pad2(e % 60)}`,
      assumedMeridiem: false,
    };
  }

  // ── No meridiem at all, both hours 1-12 ──────────────────────────────────
  // Genuinely ambiguous ("3:30-4:30" is 03:30 or 15:30). Rather than dropping
  // the header — which is what produced the empty-time collisions — read it on
  // the institute's own clock and mark it ASSUMED so the admin reviews it:
  // 1-7 o'clock is afternoon/evening coaching, 8-12 is morning.
  const startIsPM = startHour >= 1 && startHour <= 7;
  const s24 = to24(startHour, startIsPM);
  let e24 = to24(endHour, endHour >= 1 && endHour <= 7);
  // Keep the range moving forwards across the noon boundary (11:30-12:30).
  if (e24 * 60 + endMin <= s24 * 60 + startMin) e24 = to24(endHour, !(endHour >= 1 && endHour <= 7));

  const s = s24 * 60 + startMin;
  const e = e24 * 60 + endMin;
  if (e <= s || e - s > 180) return null;
  return {
    startTimeSlot: `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`,
    endTimeSlot: `${pad2(Math.floor(e / 60))}:${pad2(e % 60)}`,
    assumedMeridiem: true,
  };
}

export interface ParsedRowLabel {
  classLevel: string;
  batch: string;
  /** True when no class number could be read and the whole label became the batch. */
  needsReview: boolean;
}

/**
 * Split a verbatim row label ("8th adv", "11th JEE B1", "7th") into
 * classLevel + batch. The model only transcribes the label; it never decides
 * this split itself, removing a class of drift where the same row could be
 * split differently across cells.
 *
 * ── Why this no longer returns null ─────────────────────────────────────────
 * It used to require the label to START with digits, so "Class 10",
 * "Foundation", "NEET Dropper", "Batch A" and "JEE 11th" returned null — and
 * the caller dropped EVERY CELL IN THAT ROW without telling anyone. Losing a
 * whole row of real classes because its heading is worded differently is the
 * worst failure this pipeline has. A leading number is now preferred, an
 * embedded number is accepted, and a label with no number at all still yields
 * a row, flagged for the admin to complete.
 */
export function parseRowLabel(label: string): ParsedRowLabel {
  const text = String(label || '').trim();

  // Preferred: the label opens with the class number — "8th adv", "11 JEE B1".
  const leading = text.match(/^(\d{1,2})\s*(?:st|nd|rd|th)?\.?\s*(.*)$/i);
  if (leading) {
    return { classLevel: leading[1], batch: leading[2].trim(), needsReview: false };
  }

  // Accepted: the number appears after a word — "Class 10", "JEE 11th",
  // "Std. 9 B1". Take the first 1-2 digit run as the class and keep the rest,
  // minus a leading "class"/"std"/"standard" noise word, as the batch.
  const embedded = text.match(/^(.*?)\b(\d{1,2})\s*(?:st|nd|rd|th)?\.?\b(.*)$/i);
  if (embedded) {
    // Strip the noise word AND the punctuation it leaves behind ("Std." -> "").
    const before = embedded[1]
      .replace(/\b(class|std|standard|grade)\b/gi, ' ')
      .replace(/[.,:;\-–—]/g, ' ')
      .trim();
    const after = embedded[3].replace(/^[.,:;\-–—\s]+/, '').trim();
    const batch = [before, after].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    return { classLevel: embedded[2], batch, needsReview: false };
  }

  // No number anywhere — "Foundation", "NEET Dropper", "Batch A". Keep the row.
  return { classLevel: '', batch: text, needsReview: true };
}

// A populated timetable cell is a teacher allocation (+ optional room/note),
// NOT a general announcement or reminder — those must never become schedule
// entries.
//
// ── Why this is no longer a word count ──────────────────────────────────────
// The rule used to be "keep if it has an honorific, OR ends in a number, OR is
// at most THREE words". That cliff silently deleted ordinary allocations the
// moment a full name met a two-word subject: "Nitesh Thakur Organic Chemistry",
// "Soniya Arora Physical Chemistry" and "Abir Chatterjee Maths Adv" were all
// dropped as "announcements". The test is now inverted — keep the cell unless
// it actually reads like prose — because the cost of the two errors is not
// symmetric: a wrongly-kept announcement is one row the admin deletes on the
// review screen, while a wrongly-dropped class is a class that silently never
// existed.
const ANNOUNCEMENT_RE =
  /\b(?:please|kindly|note|notice|reminder|inform|informed|all\s+students|holiday|no\s+class(?:es)?|cancell?ed|postponed|will\s+be|has\s+been|should|must|bring|submit|exam\s+on|test\s+on)\b/i;

export function looksLikeScheduleCell(rawText: string): boolean {
  const text = String(rawText || '').trim();
  if (!text) return false;

  // Prose markers win outright — an announcement can still be short.
  if (ANNOUNCEMENT_RE.test(text)) return false;
  // A sentence break followed by more words is prose, not an allocation.
  if (/[.!?]\s+\w/.test(text)) return false;

  // Strong positive signals, unchanged.
  if (HONORIFIC_RE.test(text)) return true;
  if (/\d{1,2}\s*$/.test(text)) return true;

  // Anything else short enough to be a name (+ subject/batch) is an allocation.
  // Eight words is comfortably above "Firstname Lastname Organic Chemistry
  // Batch B1" and still well below anything that reads as a notice.
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return wordCount <= 8;
}
