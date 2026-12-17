// routes/portal.js
//
// Parent Portal (public/portal.html) + the admin endpoints that feed it.
//
// Data model (see db.js):
//   classSessions  — dated meetings of a class, added by an admin
//   sessionRecords — one row per (session, student): attendance + report
//
// A student's schedule = the sessions of every class they have a
// non-cancelled booking in, on the weekdays they attend (bookings.days;
// empty = every day the class meets), from their start date on
// (bookings.startDate; empty = from the first class). Each session gets a status for the parent:
//   attended  — record says 'present'  (green check, report viewable)
//   absent    — record says 'absent'   (red X, no report)
//   upcoming  — no record yet          (circle, "class hasn't started yet")
//
// A past session with no record yet also shows as 'upcoming' to parents
// (attendance just hasn't been entered); the admin roster flags those.
// Exception: after-school classes (see isAfterSchool) default to 'attended'
// once the session is over, unless the student is marked absent.
const express = require('express');
const { readTable, writeTable, nextId } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { isParentOf, studentsForUser } = require('../family');

const router = express.Router();

const TIMEZONE = 'America/New_York'; // the center's local time

// Today's date as YYYY-MM-DD in the center's timezone.
function todayLocal() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE }).format(new Date());
}

function isValidDate(d) {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z'));
}

function isValidTime(t) {
  return t === '' || (typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
}

// Bookings that belong to a student. Matches on studentId (whichever parent
// booked it), and falls back to name + main parent account for older
// bookings made before studentId existed.
function bookingsForStudent(student, bookings) {
  return bookings.filter((b) =>
    b.status !== 'cancelled' &&
    (b.studentId != null
      ? b.studentId === student.id
      : b.userId === student.userId &&
        (b.studentName || '').trim().toLowerCase() === student.name.trim().toLowerCase())
  );
}

// --- Which days a student attends ---
// bookings.days holds weekday numbers ('2,4' = Tue + Thu). Empty = all days
// the class meets. A student only "has" the sessions on their days.
function weekdayOf(isoDate) {
  return new Date(isoDate + 'T00:00:00Z').getUTCDay();
}
function parseDays(str) {
  return String(str || '').split(',').map((x) => parseInt(x, 10)).filter((n) => n >= 0 && n <= 6);
}
function attends(booking, session) {
  if (booking.startDate && session.date < booking.startDate) return false; // joined later
  if (booking.endDate && session.date > booking.endDate) return false;     // their sessions are used up
  const days = parseDays(booking.days);
  return days.length === 0 || days.includes(weekdayOf(session.date));
}
// --- Generating a student's class dates on enrollment ---
// Days with no classes when dates are generated automatically. Add to this
// list for new holidays / breaks (YYYY-MM-DD).
const HOLIDAYS = new Set([
  '2026-11-26', '2026-11-27', '2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01',
]);
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function addDaysIso(iso, n) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Reads days + times out of a class's schedule text, e.g.
// "Tuesdays 4:30 – 5:30 PM" or "Monday to Friday 2:30 – 4:30 PM".
function parseScheduleText(text) {
  const t = String(text || '').toLowerCase();
  let days = [];
  const range = t.match(/(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\s+(?:to|through|-|–)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)/);
  if (range) {
    const a = DAY_NAMES.indexOf(range[1]); const b = DAY_NAMES.indexOf(range[2]);
    for (let d = a; d <= b; d++) days.push(d);
  } else {
    DAY_NAMES.forEach((n, i) => { if (t.includes(n) || new RegExp(`\\b${n.slice(0, 3)}s?\\b`).test(t)) days.push(i); });
  }
  const m = t.match(/(\d{1,2}):(\d{2})\s*(am|pm)?\s*[–-]\s*(\d{1,2}):(\d{2})\s*(am|pm)?/);
  if (!days.length || !m) return null;
  const to24 = (h, min, ampm) => {
    h = parseInt(h, 10);
    if (ampm === 'pm' && h < 12) h += 12;
    if (ampm === 'am' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:${min}`;
  };
  const endAmPm = m[6] || 'pm';
  let startTime = to24(m[1], m[2], m[3] || endAmPm);
  const endTime = to24(m[4], m[5], endAmPm);
  if (!m[3] && startTime > endTime) startTime = to24(m[1], m[2], 'am');
  return { days, startTime, endTime };
}

// A class's weekly pattern: Map(weekday -> { startTime, endTime }). Taken
// from its existing dates (so extra days added in Class Dates count), or
// from its schedule text if it has no dates yet.
function classPattern(cls, sessions) {
  const pattern = new Map();
  const mine = sessions.filter((s) => s.classId === cls.id).sort((a, b) => b.date.localeCompare(a.date));
  for (const s of mine) {
    const wd = weekdayOf(s.date);
    if (!pattern.has(wd)) pattern.set(wd, { startTime: s.startTime, endTime: s.endTime }); // most recent wins
  }
  if (!pattern.size) {
    const parsed = parseScheduleText(cls.schedule);
    if (parsed) parsed.days.forEach((d) => pattern.set(d, { startTime: parsed.startTime, endTime: parsed.endTime }));
  }
  return pattern;
}

// Makes sure the class has `count` dates on `days` from `startDate` on
// (skipping HOLIDAYS unless a date already exists), creating missing ones.
// Returns the date of the last of those sessions. Writes classSessions.
function generateDates(cls, days, startDate, count) {
  const sessions = readTable('classSessions');
  const pattern = classPattern(cls, sessions);
  const useDays = (days.length ? days : [...pattern.keys()]).filter((d) => pattern.has(d));
  if (!useDays.length) return { error: 'This class has no meeting days yet. Add its dates in Class Sessions, or set its schedule (e.g. "Tuesdays 4:30 – 5:30 PM").' };

  const existing = new Map(sessions.filter((s) => s.classId === cls.id).map((s) => [s.date, s]));
  let date = startDate;
  let found = 0;
  let last = null;
  let created = 0;
  const now = new Date().toISOString();
  for (let i = 0; i < 800 && found < count; i++, date = addDaysIso(date, 1)) {
    const wd = weekdayOf(date);
    if (!useDays.includes(wd)) continue;
    if (!existing.has(date)) {
      if (HOLIDAYS.has(date)) continue;
      const p = pattern.get(wd);
      const s = { id: nextId('classSessions'), classId: cls.id, date, startTime: p.startTime, endTime: p.endTime, topic: '', createdAt: now };
      sessions.push(s);
      existing.set(date, s);
      created++;
    }
    found++;
    last = date;
  }
  if (created) writeTable('classSessions', sessions);
  return { endDate: last, created };
}

// '' / null -> null; otherwise a whole number 1-100 (undefined = invalid).
function cleanSessions(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : undefined;
}

// '' / null -> null (from the first class); otherwise must be YYYY-MM-DD.
function cleanStartDate(v) {
  if (v === '' || v == null) return null;
  return isValidDate(String(v)) ? String(v) : undefined; // undefined = invalid
}
function cleanDays(input) {
  if (!Array.isArray(input)) return '';
  const days = [...new Set(input.map((x) => parseInt(x, 10)).filter((n) => n >= 0 && n <= 6))].sort();
  return days.join(',');
}

// After-school program (e.g. "After-school Homework Help"): students are
// marked Present by default. Once a session's time has passed, an enrolled
// student with no attendance entered counts as present; staff only mark the
// absences. (Matched on the class subject/title, so new after-school classes
// get it automatically.)
function isAfterSchool(cls) {
  return !!cls && /after[\s-]?school/i.test(`${cls.subject || ''} ${cls.title || ''}`);
}
// Current time HH:MM in the center's timezone.
function nowLocalTime() {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
}
// Has this session finished (date before today, or today and past its end time)?
function sessionOver(session) {
  const today = todayLocal();
  if (session.date < today) return true;
  return session.date === today && !!session.endTime && nowLocalTime() >= session.endTime;
}
function defaultsToPresent(cls, session) {
  return isAfterSchool(cls) && sessionOver(session);
}

function sessionStatus(record, cls, session) {
  if (!record) return cls && session && defaultsToPresent(cls, session) ? 'attended' : 'upcoming';
  return record.attendance === 'present' ? 'attended' : 'absent';
}

// Loads a student and checks the logged-in parent owns them (admins may
// view any student, which is handy for previewing what a parent sees).
function loadOwnedStudent(req, res) {
  const id = parseInt(req.params.studentId, 10);
  const student = readTable('students').find((s) => s.id === id);
  if (!student || (!isParentOf(student, req.user.id) && req.user.role !== 'admin')) {
    res.status(404).json({ error: 'Student not found on your account.' });
    return null;
  }
  return student;
}

// Builds the full, date-sorted schedule for one student.
function buildSchedule(student) {
  const classes = readTable('classes');
  const bookingByClass = new Map(bookingsForStudent(student, readTable('bookings')).map((b) => [b.classId, b]));
  const records = readTable('sessionRecords').filter((r) => r.studentId === student.id);
  const recordBySession = new Map(records.map((r) => [r.sessionId, r]));

  return readTable('classSessions')
    .filter((s) => bookingByClass.has(s.classId) && attends(bookingByClass.get(s.classId), s))
    .map((s) => {
      const cls = classes.find((c) => c.id === s.classId);
      return {
        sessionId: s.id,
        classId: s.classId,
        classTitle: cls ? cls.title : 'Class',
        subject: cls ? cls.subject : '',
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        topic: s.topic,
        status: sessionStatus(recordBySession.get(s.id), cls, s),
      };
    })
    .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
}

// ======================= Parent endpoints =======================

// GET /api/portal/students — the logged-in parent's children, with counts.
// Admins can pass ?parentId=N to see a parent's view (admin "Parent View").
router.get('/students', requireAuth, (req, res) => {
  let parentId = req.user.id;
  let parent = null;
  if (req.query.parentId && req.user.role === 'admin') {
    parentId = parseInt(req.query.parentId, 10);
    const u = readTable('users').find((x) => x.id === parentId);
    if (!u) return res.status(404).json({ error: 'Parent not found.' });
    parent = { id: u.id, name: u.name };
  }
  const students = studentsForUser(parentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const classes = readTable('classes');
  const bookings = readTable('bookings');

  const result = students.map((s) => {
    const schedule = buildSchedule(s);
    const classIds = [...new Set(bookingsForStudent(s, bookings).map((b) => b.classId))];
    return {
      id: s.id,
      name: s.name,
      grade: s.grade || '',
      classes: classIds.map((id) => (classes.find((c) => c.id === id) || {}).title).filter(Boolean),
      counts: {
        total: schedule.length,
        attended: schedule.filter((x) => x.status === 'attended').length,
        absent: schedule.filter((x) => x.status === 'absent').length,
        upcoming: schedule.filter((x) => x.status === 'upcoming').length,
      },
    };
  });
  res.json({ students: result, parent });
});

// GET /api/portal/students/:studentId/schedule — every scheduled date
router.get('/students/:studentId/schedule', requireAuth, (req, res) => {
  const student = loadOwnedStudent(req, res);
  if (!student) return;
  res.json({
    student: { id: student.id, name: student.name, grade: student.grade || '' },
    today: todayLocal(),
    sessions: buildSchedule(student),
  });
});

// GET /api/portal/students/:studentId/sessions/:sessionId — one date's report
router.get('/students/:studentId/sessions/:sessionId', requireAuth, (req, res) => {
  const student = loadOwnedStudent(req, res);
  if (!student) return;

  const sessionId = parseInt(req.params.sessionId, 10);
  const entry = buildSchedule(student).find((s) => s.sessionId === sessionId);
  if (!entry) return res.status(404).json({ error: 'That class date was not found for this student.' });

  let report = null;
  if (entry.status === 'attended') {
    const r = readTable('sessionRecords').find((x) => x.sessionId === sessionId && x.studentId === student.id);
    if (r) report = {
      score: r.score,
      participation: r.participation,
      homework: r.homework,
      skills: r.skills,
      strengths: r.strengths,
      improve: r.improve,
      comments: r.comments,
      updatedAt: r.updatedAt,
    };
  }
  res.json({ student: { id: student.id, name: student.name }, session: entry, report });
});

// ======================= Admin endpoints =======================

// GET /api/portal/admin/sessions?classId=3 — sessions of a class, with
// how many records have been entered for each
router.get('/admin/sessions', requireAdmin, (req, res) => {
  const classId = parseInt(req.query.classId, 10);
  if (!classId) return res.status(400).json({ error: 'classId is required.' });
  const records = readTable('sessionRecords');
  const classBookings = readTable('bookings').filter((b) => b.classId === classId && b.status !== 'cancelled');
  const cls = readTable('classes').find((c) => c.id === classId);
  const sessions = readTable('classSessions')
    .filter((s) => s.classId === classId)
    .map((s) => {
      const rs = records.filter((r) => r.sessionId === s.id);
      const present = rs.filter((r) => r.attendance === 'present').length;
      const absent = rs.filter((r) => r.attendance === 'absent').length;
      const enrolled = classBookings.filter((b) => attends(b, s)).length;
      // After-school: anyone not marked counts as present once the session is over
      const defaultPresent = defaultsToPresent(cls, s) ? Math.max(0, enrolled - present - absent) : 0;
      return { ...s, present: present + defaultPresent, absent, enrolled, defaultPresent };
    })
    .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  res.json({ today: todayLocal(), sessions });
});

// POST /api/portal/admin/sessions — add one or more dates to a class
// body: { classId, dates: ['2026-12-05', ...], startTime, endTime, topic }
router.post('/admin/sessions', requireAdmin, (req, res) => {
  const classId = parseInt(req.body.classId, 10);
  const dates = Array.isArray(req.body.dates) ? req.body.dates : [];
  const startTime = (req.body.startTime || '').trim();
  const endTime = (req.body.endTime || '').trim();
  const topic = (req.body.topic || '').trim();

  if (!classId || !readTable('classes').find((c) => c.id === classId)) {
    return res.status(400).json({ error: 'Pick a valid class.' });
  }
  if (dates.length === 0 || dates.length > 100) {
    return res.status(400).json({ error: 'Provide between 1 and 100 dates.' });
  }
  if (!dates.every(isValidDate)) return res.status(400).json({ error: 'Dates must be YYYY-MM-DD.' });
  if (!isValidTime(startTime) || !isValidTime(endTime)) {
    return res.status(400).json({ error: 'Times must be HH:MM.' });
  }

  const sessions = readTable('classSessions');
  const existing = new Set(sessions.filter((s) => s.classId === classId).map((s) => s.date + '|' + s.startTime));
  const created = [];
  for (const date of [...new Set(dates)]) {
    if (existing.has(date + '|' + startTime)) continue; // skip duplicates
    const s = { id: nextId('classSessions'), classId, date, startTime, endTime, topic, createdAt: new Date().toISOString() };
    sessions.push(s);
    created.push(s);
  }
  writeTable('classSessions', sessions);
  res.status(201).json({ created, skipped: dates.length - created.length });
});

// PUT /api/portal/admin/sessions/:id — edit a date/time/topic
router.put('/admin/sessions/:id', requireAdmin, (req, res) => {
  const sessions = readTable('classSessions');
  const idx = sessions.findIndex((s) => s.id === parseInt(req.params.id, 10));
  if (idx === -1) return res.status(404).json({ error: 'Session not found.' });

  const s = sessions[idx];
  const date = req.body.date != null ? String(req.body.date).trim() : s.date;
  const startTime = req.body.startTime != null ? String(req.body.startTime).trim() : s.startTime;
  const endTime = req.body.endTime != null ? String(req.body.endTime).trim() : s.endTime;
  if (!isValidDate(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD.' });
  if (!isValidTime(startTime) || !isValidTime(endTime)) return res.status(400).json({ error: 'Times must be HH:MM.' });
  if (startTime && endTime && endTime <= startTime) return res.status(400).json({ error: 'End time must be after the start time.' });
  if (sessions.some((x) => x.id !== s.id && x.classId === s.classId && x.date === date && x.startTime === startTime)) {
    return res.status(409).json({ error: 'This class already has a date at that day and time.' });
  }

  const moved = { ...s, date, startTime, endTime, topic: req.body.topic != null ? String(req.body.topic).trim() : s.topic };

  // Moving a date shouldn't make it disappear for students who had it:
  // stretch their start/end dates to cover the new date. A student whose
  // days don't include the new weekday will no longer see it; they're
  // returned in `notShownTo` so the admin can be told.
  const notShownTo = [];
  sessions[idx] = moved;
  if (date !== s.date) {
    const bookings = readTable('bookings');
    const classDates = sessions.filter((x) => x.classId === s.classId);
    let changed = false;
    for (const b of bookings) {
      if (b.classId !== s.classId || b.status === 'cancelled' || !attends(b, s)) continue;
      if (b.startDate && date < b.startDate) { b.startDate = date; changed = true; }
      if (b.sessions) {
        // their end = the date of their Nth session after the move
        const mine = classDates
          .filter((x) => (!b.startDate || x.date >= b.startDate) && attends({ ...b, endDate: null }, x))
          .map((x) => x.date).sort();
        const end = mine[Math.min(b.sessions, mine.length) - 1] || b.endDate;
        if (end !== b.endDate) { b.endDate = end; changed = true; }
      } else if (b.endDate && date > b.endDate) {
        b.endDate = date; changed = true;
      }
      if (!attends(b, moved)) notShownTo.push(b.studentName);
    }
    if (changed) writeTable('bookings', bookings);
  }

  writeTable('classSessions', sessions);
  res.json({ session: moved, notShownTo });
});

// DELETE /api/portal/admin/sessions/:id — remove a date (and its records)
router.delete('/admin/sessions/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const sessions = readTable('classSessions');
  if (!sessions.find((s) => s.id === id)) return res.status(404).json({ error: 'Session not found.' });
  writeTable('classSessions', sessions.filter((s) => s.id !== id));
  writeTable('sessionRecords', readTable('sessionRecords').filter((r) => r.sessionId !== id));
  res.json({ ok: true });
});

// GET /api/portal/admin/sessions/:id/roster — enrolled students + records
router.get('/admin/sessions/:id/roster', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const session = readTable('classSessions').find((s) => s.id === id);
  if (!session) return res.status(404).json({ error: 'Session not found.' });

  const students = readTable('students');
  const records = readTable('sessionRecords').filter((r) => r.sessionId === id);
  const bookings = readTable('bookings').filter((b) => b.classId === session.classId && b.status !== 'cancelled' && attends(b, session));
  const cls = readTable('classes').find((c) => c.id === session.classId);
  const defaultPresent = defaultsToPresent(cls, session);

  // Resolve each booking to a saved student (needed so reports link to the
  // child the parent sees in the portal). Older bookings without studentId
  // are matched by name on the same parent account.
  const roster = [];
  const seen = new Set();
  for (const b of bookings) {
    const st = b.studentId != null
      ? students.find((s) => s.id === b.studentId)
      : students.find((s) => s.userId === b.userId && s.name.trim().toLowerCase() === (b.studentName || '').trim().toLowerCase());
    if (!st) {
      roster.push({ studentId: null, name: b.studentName, unlinked: true, record: null });
      continue;
    }
    if (seen.has(st.id)) continue;
    seen.add(st.id);
    // After-school: no attendance entered + session over = Present by default
    const saved = records.find((r) => r.studentId === st.id) || null;
    const record = saved || (defaultPresent ? { attendance: 'present', isDefault: true } : null);
    roster.push({ studentId: st.id, name: st.name, grade: st.grade || '', record });
  }
  roster.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ session: { ...session, classTitle: cls ? cls.title : '' }, roster });
});

// POST /api/portal/admin/enroll — admin enrolls a saved student in a class
// (for sign-ups taken in person). Creates a normal booking on the parent's
// account, so it also shows up in the parent's "My Bookings".
// body: { classId, studentId, days: [2, 4], startDate: 'YYYY-MM-DD', sessions: 10 }
// days, startDate and sessions are optional (empty = every class day / from
// the first class / no end). With sessions, the student's next N class dates
// are created automatically from startDate (today if empty).
router.post('/admin/enroll', requireAdmin, (req, res) => {
  let startDate = cleanStartDate(req.body.startDate);
  if (startDate === undefined) return res.status(400).json({ error: 'Start date must be YYYY-MM-DD.' });
  const sessionCount = cleanSessions(req.body.sessions);
  if (sessionCount === undefined) return res.status(400).json({ error: 'Sessions must be a whole number from 1 to 100.' });
  if (sessionCount && !startDate) startDate = todayLocal();
  const classId = parseInt(req.body.classId, 10);
  const studentId = parseInt(req.body.studentId, 10);
  const cls = readTable('classes').find((c) => c.id === classId);
  const student = readTable('students').find((s) => s.id === studentId);
  if (!cls) return res.status(404).json({ error: 'Class not found.' });
  if (!student) return res.status(404).json({ error: 'Student not found.' });

  const bookings = readTable('bookings');
  if (bookingsForStudent(student, bookings).some((b) => b.classId === classId)) {
    return res.status(409).json({ error: `${student.name} is already enrolled in this class.` });
  }
  const active = bookings.filter((b) => b.classId === classId && b.status !== 'cancelled');
  if (active.length >= cls.capacity) {
    return res.status(409).json({ error: 'This class is full.' });
  }

  const days = cleanDays(req.body.days);
  let endDate = null;
  if (sessionCount) {
    const gen = generateDates(cls, parseDays(days), startDate, sessionCount);
    if (gen.error) return res.status(400).json({ error: gen.error });
    endDate = gen.endDate;
  }

  const booking = {
    id: nextId('bookings'),
    classId,
    userId: student.userId,
    studentName: student.name,
    studentAge: student.age,
    notes: 'Enrolled by admin',
    status: 'confirmed',
    createdAt: new Date().toISOString(),
    studentId: student.id,
    studentGrade: student.grade || null,
    days,
    startDate,
    sessions: sessionCount,
    endDate,
  };
  bookings.push(booking);
  writeTable('bookings', bookings);
  res.status(201).json({ booking });
});

// GET /api/portal/admin/classes/:classId/enrollments — who is enrolled in a
// class and on which days, plus the weekdays the class has dates on
router.get('/admin/classes/:classId/enrollments', requireAdmin, (req, res) => {
  const classId = parseInt(req.params.classId, 10);
  if (!readTable('classes').find((c) => c.id === classId)) return res.status(404).json({ error: 'Class not found.' });

  const cls = readTable('classes').find((c) => c.id === classId);
  const weekdays = [...classPattern(cls, readTable('classSessions')).keys()].sort();
  const students = readTable('students');
  const users = readTable('users');
  const enrollments = readTable('bookings')
    .filter((b) => b.classId === classId && b.status !== 'cancelled')
    .map((b) => {
      const st = b.studentId != null
        ? students.find((s) => s.id === b.studentId)
        : students.find((s) => s.userId === b.userId && s.name.trim().toLowerCase() === (b.studentName || '').trim().toLowerCase());
      const parent = users.find((u) => u.id === b.userId);
      return {
        bookingId: b.id,
        studentId: st ? st.id : null,
        name: st ? st.name : b.studentName,
        grade: (st && st.grade) || b.studentGrade || '',
        parentName: parent ? parent.name : '',
        days: parseDays(b.days),
        startDate: b.startDate || null,
        sessions: b.sessions || null,
        endDate: b.endDate || null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ weekdays, enrollments });
});

// GET /api/portal/admin/students/:studentId/enrollments — every class, with
// the weekdays it has dates on and whether this student is enrolled (and on
// which days). Feeds the admin "Enroll" section.
router.get('/admin/students/:studentId/enrollments', requireAdmin, (req, res) => {
  const studentId = parseInt(req.params.studentId, 10);
  const student = readTable('students').find((s) => s.id === studentId);
  if (!student) return res.status(404).json({ error: 'Student not found.' });

  const sessions = readTable('classSessions');
  const allBookings = readTable('bookings');
  const mine = bookingsForStudent(student, allBookings);
  const classes = readTable('classes').map((c) => {
    const b = mine.find((x) => x.classId === c.id);
    const active = allBookings.filter((x) => x.classId === c.id && x.status !== 'cancelled').length;
    return {
      id: c.id,
      title: c.title,
      schedule: c.schedule,
      ageMin: c.ageMin,
      ageMax: c.ageMax,
      spotsLeft: Math.max(0, c.capacity - active),
      weekdays: [...classPattern(c, sessions).keys()].sort(),
      enrolled: b ? { bookingId: b.id, days: parseDays(b.days), startDate: b.startDate || null, sessions: b.sessions || null, endDate: b.endDate || null } : null,
    };
  });
  res.json({ student: { id: student.id, name: student.name, grade: student.grade || '' }, classes });
});

// PUT /api/portal/admin/enrollments/:bookingId — change which days a
// student attends, when they start and/or how many sessions. body: any of
// { days: [2, 4] } (empty = every day), { startDate: 'YYYY-MM-DD' } ('' =
// from the first class), { sessions: 10 } ('' = no end)
router.put('/admin/enrollments/:bookingId', requireAdmin, (req, res) => {
  const bookings = readTable('bookings');
  const idx = bookings.findIndex((b) => b.id === parseInt(req.params.bookingId, 10));
  if (idx === -1) return res.status(404).json({ error: 'Enrollment not found.' });
  const update = {};
  if ('days' in req.body) update.days = cleanDays(req.body.days);
  if ('startDate' in req.body) {
    const startDate = cleanStartDate(req.body.startDate);
    if (startDate === undefined) return res.status(400).json({ error: 'Start date must be YYYY-MM-DD.' });
    update.startDate = startDate;
  }
  if ('sessions' in req.body) {
    const n = cleanSessions(req.body.sessions);
    if (n === undefined) return res.status(400).json({ error: 'Sessions must be a whole number from 1 to 100.' });
    update.sessions = n;
  }
  const b = { ...bookings[idx], ...update };
  // A session-count enrollment: regenerate its dates for the new days /
  // start / count, and move its end date.
  if (b.sessions) {
    if (!b.startDate) b.startDate = todayLocal();
    const cls = readTable('classes').find((c) => c.id === b.classId);
    const gen = cls ? generateDates(cls, parseDays(b.days), b.startDate, b.sessions) : { error: 'Class not found.' };
    if (gen.error) return res.status(400).json({ error: gen.error });
    b.endDate = gen.endDate;
  } else {
    b.endDate = null;
  }
  bookings[idx] = b;
  writeTable('bookings', bookings);
  res.json({ ok: true, days: parseDays(b.days), startDate: b.startDate || null, sessions: b.sessions || null, endDate: b.endDate || null });
});

// DELETE /api/portal/admin/enrollments/:bookingId — unenroll (the booking is
// marked cancelled, same as cancelling it from Bookings; past attendance and
// reports are kept)
router.delete('/admin/enrollments/:bookingId', requireAdmin, (req, res) => {
  const bookings = readTable('bookings');
  const idx = bookings.findIndex((b) => b.id === parseInt(req.params.bookingId, 10));
  if (idx === -1) return res.status(404).json({ error: 'Enrollment not found.' });
  bookings[idx] = { ...bookings[idx], status: 'cancelled' };
  writeTable('bookings', bookings);
  res.json({ ok: true });
});

function cleanInt(v, min, max) {
  if (v === '' || v == null) return null;
  const n = Math.round(Number(v));
  if (Number.isNaN(n) || n < min || n > max) return undefined; // invalid
  return n;
}

// PUT /api/portal/admin/sessions/:id/records — save attendance + reports
// body: { records: [{ studentId, attendance: 'present'|'absent'|'', score,
//   participation, homework, skills, strengths, improve, comments }] }
// attendance '' clears that student's record (back to "not started").
router.put('/admin/sessions/:id/records', requireAdmin, (req, res) => {
  const sessionId = parseInt(req.params.id, 10);
  const session = readTable('classSessions').find((s) => s.id === sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found.' });
  const input = Array.isArray(req.body.records) ? req.body.records : null;
  if (!input) return res.status(400).json({ error: 'records must be an array.' });

  const studentIds = new Set(readTable('students').map((s) => s.id));
  const HOMEWORK = ['', 'complete', 'partial', 'missing', 'none'];
  let records = readTable('sessionRecords');
  const now = new Date().toISOString();

  for (const r of input) {
    const studentId = parseInt(r.studentId, 10);
    if (!studentIds.has(studentId)) return res.status(400).json({ error: `Unknown student ${r.studentId}.` });
    const attendance = (r.attendance || '').trim();
    if (!['', 'present', 'absent'].includes(attendance)) {
      return res.status(400).json({ error: 'attendance must be present, absent, or blank.' });
    }

    const idx = records.findIndex((x) => x.sessionId === sessionId && x.studentId === studentId);
    if (attendance === '') {
      if (idx !== -1) records.splice(idx, 1);
      continue;
    }

    const score = cleanInt(r.score, 0, 100);
    const participation = cleanInt(r.participation, 1, 5);
    if (score === undefined) return res.status(400).json({ error: 'Score must be 0–100.' });
    if (participation === undefined) return res.status(400).json({ error: 'Participation must be 1–5.' });
    const homework = (r.homework || '').trim();
    if (!HOMEWORK.includes(homework)) return res.status(400).json({ error: 'Invalid homework value.' });

    const row = {
      sessionId,
      studentId,
      attendance,
      score,
      participation,
      homework,
      skills: String(r.skills || '').trim().slice(0, 2000),
      strengths: String(r.strengths || '').trim().slice(0, 2000),
      improve: String(r.improve || '').trim().slice(0, 2000),
      comments: String(r.comments || '').trim().slice(0, 4000),
      updatedAt: now,
    };
    if (idx === -1) records.push({ id: nextId('sessionRecords'), createdAt: now, ...row });
    else records[idx] = { ...records[idx], ...row };
  }

  writeTable('sessionRecords', records);
  res.json({ ok: true });
});

module.exports = router;
