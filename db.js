// db.js
// SQLite-backed "database" using better-sqlite3. All data lives in one
// file: data/eep.db (git-ignored — see .gitignore).
//
// This keeps the exact same readTable/writeTable/nextId interface the
// JSON-file version had, so routes/*.js, middleware/*.js, and seed.js
// don't need any changes. Internally, though, this now gives us real
// SQL tables, indexed lookups, and transaction-safe writes instead of
// rewriting a whole JSON file on every change.
//
// Migrating existing data/*.json files into this database (e.g. after
// a fresh deploy, or moving from the old JSON-file version) is done by
// migrate-json-to-sqlite.js — run `npm run migrate` once.

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'eep.db');

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL'); // safer under concurrent reads/writes, and faster

// If an existing eventRegistrations table still has the old
// name/phone/address shape (before registration was changed to ask for
// student name/grade/age, matching class enrollment), drop it so the
// CREATE TABLE below recreates it with the new shape. This table only
// ever held test data at this point (confirmed with the user), so a
// one-time reset is safe — no column-by-column migration needed.
const existingTableNames = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
if (existingTableNames.includes('eventRegistrations')) {
  const eventRegCols = db.prepare('PRAGMA table_info(eventRegistrations)').all().map((c) => c.name);
  if (!eventRegCols.includes('studentName')) {
    db.exec('DROP TABLE eventRegistrations');
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id           INTEGER PRIMARY KEY,
    name         TEXT NOT NULL,
    email        TEXT NOT NULL UNIQUE,
    passwordHash TEXT NOT NULL,
    role         TEXT NOT NULL DEFAULT 'parent',
    phone        TEXT,
    address      TEXT,
    createdAt    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS classes (
    id          INTEGER PRIMARY KEY,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    subject     TEXT NOT NULL,
    ageMin      INTEGER NOT NULL,
    ageMax      INTEGER NOT NULL,
    format      TEXT NOT NULL,
    price       REAL NOT NULL,
    priceUnit   TEXT NOT NULL DEFAULT 'per class',
    schedule    TEXT NOT NULL DEFAULT '',
    image       TEXT NOT NULL DEFAULT '',
    capacity    INTEGER NOT NULL DEFAULT 10,
    rating      REAL,
    createdAt   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bookings (
    id          INTEGER PRIMARY KEY,
    classId     INTEGER NOT NULL,
    userId      INTEGER NOT NULL,
    studentName TEXT NOT NULL,
    studentGrade TEXT,
    studentAge  INTEGER,
    notes       TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'confirmed',
    createdAt   TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_bookings_classId ON bookings(classId);
  CREATE INDEX IF NOT EXISTS idx_bookings_userId ON bookings(userId);

  CREATE TABLE IF NOT EXISTS passwordResets (
    id        INTEGER PRIMARY KEY,
    userId    INTEGER NOT NULL,
    tokenHash TEXT NOT NULL,
    expiresAt TEXT NOT NULL,
    used      INTEGER NOT NULL DEFAULT 0,
    createdAt TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_passwordResets_tokenHash ON passwordResets(tokenHash);
  CREATE INDEX IF NOT EXISTS idx_passwordResets_userId ON passwordResets(userId);

  -- Workshop Event registrations (events themselves are in the 'events'
  -- table below), tied to a real account (userId).
  -- Fields mirror class enrollment's bookings table (student name/age)
  -- plus a grade, since this is about the student, not the parent account.
  CREATE TABLE IF NOT EXISTS eventRegistrations (
    id           INTEGER PRIMARY KEY,
    userId       INTEGER NOT NULL,
    eventId      TEXT NOT NULL,
    eventName    TEXT NOT NULL,
    eventDate    TEXT NOT NULL,
    studentName  TEXT NOT NULL,
    studentGrade TEXT NOT NULL,
    studentAge   INTEGER,
    optIn        INTEGER NOT NULL DEFAULT 0,
    status       TEXT NOT NULL DEFAULT 'confirmed',
    createdAt    TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_eventRegistrations_eventId ON eventRegistrations(eventId);
  CREATE INDEX IF NOT EXISTS idx_eventRegistrations_userId ON eventRegistrations(userId);

  -- A parent's children. Light by design (Option B from an earlier design
  -- discussion): bookings/eventRegistrations keep their own freeform
  -- studentName/studentAge/studentGrade columns rather than being
  -- replaced, and get a nullable studentId (added below) that NEW rows
  -- can set to link back here. Old rows are left alone — nothing backfills
  -- them, and nothing requires a booking to reference a student record.
  CREATE TABLE IF NOT EXISTS students (
    id        INTEGER PRIMARY KEY,
    userId    INTEGER NOT NULL,
    name      TEXT NOT NULL,
    grade     TEXT,
    age       INTEGER,
    notes     TEXT NOT NULL DEFAULT '',
    createdAt TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_students_userId ON students(userId);

  -- Extra parent accounts linked to a student (e.g. a second parent),
  -- linked by an admin only. students.userId stays the main parent; a
  -- row here gives another account the same view of that child (Parent
  -- Portal, bookings, enrolling). See family.js.
  CREATE TABLE IF NOT EXISTS studentParents (
    id        INTEGER PRIMARY KEY,
    studentId INTEGER NOT NULL,
    userId    INTEGER NOT NULL,
    createdAt TEXT NOT NULL,
    UNIQUE (studentId, userId)
  );

  CREATE INDEX IF NOT EXISTS idx_studentParents_userId ON studentParents(userId);

  -- Workshop Events (calendar.html). Mirrors the columns of the old Google
  -- Sheet "Events" tab. One row = one event *or* one recurring series;
  -- routes/events.js expands a series into dated occurrences on the fly.
  -- 'slug' is the Sheet's "Event ID" (e.g. sat-oct3): it's what
  -- eventRegistrations.eventId points at (as-is for one-time events, or
  -- slug@yyyy-mm-dd for one occurrence of a recurring series), so don't
  -- change it once people have registered.
  CREATE TABLE IF NOT EXISTS events (
    id             INTEGER PRIMARY KEY,
    slug           TEXT NOT NULL UNIQUE,
    status         TEXT NOT NULL DEFAULT 'Draft',
    name           TEXT NOT NULL,
    category       TEXT NOT NULL,
    eventType      TEXT NOT NULL,
    grades         TEXT NOT NULL DEFAULT '',
    date           TEXT NOT NULL,
    recurrence     TEXT NOT NULL DEFAULT 'None',
    recurrenceEnds TEXT NOT NULL DEFAULT '',
    skipDates      TEXT NOT NULL DEFAULT '',
    startTime      TEXT NOT NULL DEFAULT '',
    endTime        TEXT NOT NULL DEFAULT '',
    capacity       INTEGER NOT NULL DEFAULT 10,
    price          REAL,
    createdAt      TEXT NOT NULL
  );

  -- Lead capture (public/assessment.html → routes/leads.js). A lead is a
  -- parent who asked for a free assessment; no account needed. The utm*
  -- and qrCode columns record which flyer/campaign brought them in.
  -- status moves New → Contacted → Assessed → Enrolled (or Lost) from
  -- the admin panel.
  CREATE TABLE IF NOT EXISTS leads (
    id           INTEGER PRIMARY KEY,
    parentName   TEXT NOT NULL,
    childName    TEXT NOT NULL DEFAULT '',
    email        TEXT NOT NULL,
    phone        TEXT NOT NULL DEFAULT '',
    studentGrade TEXT NOT NULL DEFAULT '',
    interests    TEXT NOT NULL DEFAULT '',
    message      TEXT NOT NULL DEFAULT '',
    utmSource    TEXT NOT NULL DEFAULT '',
    utmMedium    TEXT NOT NULL DEFAULT '',
    utmCampaign  TEXT NOT NULL DEFAULT '',
    qrCode       TEXT NOT NULL DEFAULT '',
    status       TEXT NOT NULL DEFAULT 'New',
    adminNotes   TEXT NOT NULL DEFAULT '',
    createdAt    TEXT NOT NULL,
    updatedAt    TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_leads_createdAt ON leads(createdAt);

  -- Quick messages from the "Contact Us" form on the home page
  -- (public/contact-form.js -> routes/messages.js). Every message is saved
  -- here and also emailed to the center, so nothing is lost if email fails.
  CREATE TABLE IF NOT EXISTS messages (
    id        INTEGER PRIMARY KEY,
    name      TEXT NOT NULL,
    email     TEXT NOT NULL,
    question  TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_createdAt ON messages(createdAt);

  -- Trackable QR links (routes/qr.js). A printed QR code points at
  -- /go/<code>; the server logs a row in qrScans and redirects to
  -- 'destination' with UTM tags added. The destination/tags can be changed
  -- from the admin panel after the flyer is printed. Don't rename 'code'
  -- once it's printed — that's what the physical QR code contains.
  CREATE TABLE IF NOT EXISTS qrLinks (
    id          INTEGER PRIMARY KEY,
    code        TEXT NOT NULL UNIQUE,
    label       TEXT NOT NULL DEFAULT '',
    destination TEXT NOT NULL DEFAULT '/assessment.html',
    utmSource   TEXT NOT NULL DEFAULT '',
    utmMedium   TEXT NOT NULL DEFAULT 'qr',
    utmCampaign TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1,
    createdAt   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS qrScans (
    id        INTEGER PRIMARY KEY,
    code      TEXT NOT NULL,
    createdAt TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_qrScans_code ON qrScans(code);

  -- Parent Portal (routes/portal.js, public/portal.html).
  -- classSessions = the individual dated meetings of a class (classes.schedule
  -- is only freeform text like "Saturdays 10am", so the actual dates live
  -- here, added from the admin panel). A student is "scheduled" for every
  -- session of every class they have a non-cancelled booking in.
  CREATE TABLE IF NOT EXISTS classSessions (
    id        INTEGER PRIMARY KEY,
    classId   INTEGER NOT NULL,
    date      TEXT NOT NULL,              -- YYYY-MM-DD
    startTime TEXT NOT NULL DEFAULT '',   -- HH:MM (24h)
    endTime   TEXT NOT NULL DEFAULT '',
    topic     TEXT NOT NULL DEFAULT '',
    createdAt TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_classSessions_classId ON classSessions(classId);

  -- One row per (session, student): attendance plus the teacher's report.
  -- attendance is 'present' or 'absent'. The report fields are only shown to
  -- parents when attendance = 'present'.
  CREATE TABLE IF NOT EXISTS sessionRecords (
    id            INTEGER PRIMARY KEY,
    sessionId     INTEGER NOT NULL,
    studentId     INTEGER NOT NULL,
    attendance    TEXT NOT NULL,
    score         INTEGER,                -- 0-100, optional
    participation INTEGER,                -- 1-5, optional
    homework      TEXT NOT NULL DEFAULT '', -- complete / partial / missing / none
    skills        TEXT NOT NULL DEFAULT '', -- what was covered / skills practiced
    strengths     TEXT NOT NULL DEFAULT '',
    improve       TEXT NOT NULL DEFAULT '', -- areas to work on
    comments      TEXT NOT NULL DEFAULT '',
    createdAt     TEXT NOT NULL,
    updatedAt     TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessionRecords_sessionId ON sessionRecords(sessionId);
  CREATE INDEX IF NOT EXISTS idx_sessionRecords_studentId ON sessionRecords(studentId);

  CREATE TABLE IF NOT EXISTS counters (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
  );
`);

// Additive migration for databases that already existed before phone/address
// were added to `users` (everyone's production database, most likely) —
// CREATE TABLE IF NOT EXISTS above only shapes a brand-new database, so an
// existing `users` table needs these columns added by hand. Safe to run on
// every startup: it only ALTERs when the column isn't already there.
const existingUserColumns = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
if (!existingUserColumns.includes('phone')) {
  db.exec('ALTER TABLE users ADD COLUMN phone TEXT');
}
if (!existingUserColumns.includes('address')) {
  db.exec('ALTER TABLE users ADD COLUMN address TEXT');
}

// Additive migration for the new students table (see above): bookings and
// eventRegistrations both already have real rows by the time this ships,
// so — unlike eventRegistrations' earlier drop-and-recreate, which was
// only safe because that table was still test-only — this adds a nullable
// studentId column by hand rather than touching existing data.
const existingBookingColumns = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
if (!existingBookingColumns.includes('studentId')) {
  db.exec('ALTER TABLE bookings ADD COLUMN studentId INTEGER');
}
if (!existingBookingColumns.includes('studentGrade')) {
  // Added so class enrollment can ask for grade, same as Workshop Event
  // registration always has. Nullable — existing bookings just read back
  // with no grade, same as how studentId was added above.
  db.exec('ALTER TABLE bookings ADD COLUMN studentGrade TEXT');
}
if (!existingBookingColumns.includes('days')) {
  // Parent Portal: which weekdays of a class this student attends, as
  // comma-separated day numbers (0 = Sunday ... 6 = Saturday), e.g. '2,4'
  // for Tuesdays and Thursdays. NULL/empty = every day the class meets.
  db.exec('ALTER TABLE bookings ADD COLUMN days TEXT');
}
if (!existingBookingColumns.includes('startDate')) {
  // Parent Portal: first date (YYYY-MM-DD) this student attends the class,
  // for students who join partway through. NULL = from the first class.
  db.exec('ALTER TABLE bookings ADD COLUMN startDate TEXT');
}
if (!existingBookingColumns.includes('sessions')) {
  // Parent Portal: number of sessions the student enrolled for (6, 10, 20…).
  // Their dates are generated on enrollment and end at endDate (the last of
  // those sessions). NULL = open-ended: every class date from startDate on.
  db.exec('ALTER TABLE bookings ADD COLUMN sessions INTEGER');
  db.exec('ALTER TABLE bookings ADD COLUMN endDate TEXT');
}
// Additive migration: per-session price on events. NULL = no price shown
// on the calendar, 0 = "Free".
const existingEventColumns = db.prepare('PRAGMA table_info(events)').all().map((c) => c.name);
if (!existingEventColumns.includes('price')) {
  db.exec('ALTER TABLE events ADD COLUMN price REAL');
}

// Additive migration: childName was added to leads after the table first
// shipped, so an existing production table needs the column added by hand.
const existingLeadColumns = db.prepare('PRAGMA table_info(leads)').all().map((c) => c.name);
if (!existingLeadColumns.includes('childName')) {
  db.exec("ALTER TABLE leads ADD COLUMN childName TEXT NOT NULL DEFAULT ''");
}

const existingEventRegColumns = db.prepare("PRAGMA table_info(eventRegistrations)").all().map((c) => c.name);
if (!existingEventRegColumns.includes('studentId')) {
  db.exec('ALTER TABLE eventRegistrations ADD COLUMN studentId INTEGER');
}

// Column order per table — matches the field names routes/*.js already
// uses on plain JS objects, so writeTable() can stay fully generic.
const TABLE_COLUMNS = {
  users: ['id', 'name', 'email', 'passwordHash', 'role', 'phone', 'address', 'createdAt'],
  classes: ['id', 'title', 'description', 'subject', 'ageMin', 'ageMax', 'format', 'price', 'priceUnit', 'schedule', 'image', 'capacity', 'rating', 'createdAt'],
  bookings: ['id', 'classId', 'userId', 'studentName', 'studentAge', 'notes', 'status', 'createdAt', 'studentId', 'studentGrade', 'days', 'startDate', 'sessions', 'endDate'],
  passwordResets: ['id', 'userId', 'tokenHash', 'expiresAt', 'used', 'createdAt'],
  eventRegistrations: ['id', 'userId', 'eventId', 'eventName', 'eventDate', 'studentName', 'studentGrade', 'studentAge', 'optIn', 'status', 'createdAt', 'studentId'],
  students: ['id', 'userId', 'name', 'grade', 'age', 'notes', 'createdAt'],
  studentParents: ['id', 'studentId', 'userId', 'createdAt'],
  classSessions: ['id', 'classId', 'date', 'startTime', 'endTime', 'topic', 'createdAt'],
  sessionRecords: ['id', 'sessionId', 'studentId', 'attendance', 'score', 'participation', 'homework', 'skills', 'strengths', 'improve', 'comments', 'createdAt', 'updatedAt'],
  events: ['id', 'slug', 'status', 'name', 'category', 'eventType', 'grades', 'date', 'recurrence', 'recurrenceEnds', 'skipDates', 'startTime', 'endTime', 'capacity', 'createdAt', 'price'],
};

const seedCounter = db.prepare('INSERT OR IGNORE INTO counters (name, value) VALUES (?, 0)');
for (const name of Object.keys(TABLE_COLUMNS)) {
  seedCounter.run(name);
}

function assertKnownTable(name) {
  if (!TABLE_COLUMNS[name]) {
    throw new Error(`Unknown table: ${name}`);
  }
}

// Reads every row from a table, in id order — same shape as before
// (an array of plain objects with the same field names).
function readTable(name) {
  assertKnownTable(name);
  return db.prepare(`SELECT * FROM ${name} ORDER BY id`).all();
}

// Replaces the ENTIRE table's contents with `data` (an array of plain
// objects) — this matches the old JSON-file behavior exactly, since
// every route reads the whole table, mutates it in JS, then calls
// writeTable() with the full array back. Wrapped in a transaction so
// it's all-or-nothing (no half-written table if something throws).
function writeTable(name, data) {
  assertKnownTable(name);
  const columns = TABLE_COLUMNS[name];
  const placeholders = columns.map(() => '?').join(', ');
  const insert = db.prepare(`INSERT INTO ${name} (${columns.join(', ')}) VALUES (${placeholders})`);
  const clear = db.prepare(`DELETE FROM ${name}`);

  const replaceAll = db.transaction((rows) => {
    clear.run();
    for (const row of rows) {
      const values = columns.map((col) => (row[col] === undefined ? null : row[col]));
      insert.run(...values);
    }
  });

  replaceAll(data);
}

// Returns the next auto-incrementing id for a table, same semantics as
// the old counters.json (a monotonically increasing counter that never
// reuses an id, even after rows are deleted).
function nextId(tableName) {
  const bump = db.transaction((name) => {
    db.prepare('INSERT OR IGNORE INTO counters (name, value) VALUES (?, 0)').run(name);
    db.prepare('UPDATE counters SET value = value + 1 WHERE name = ?').run(name);
    return db.prepare('SELECT value FROM counters WHERE name = ?').get(name).value;
  });
  return bump(tableName);
}

module.exports = {
  readTable,
  writeTable,
  nextId,
  // Exposed for migrate-json-to-sqlite.js only — everyday app code
  // should stick to readTable/writeTable/nextId above.
  _db: db,
  _TABLE_COLUMNS: TABLE_COLUMNS,
};
