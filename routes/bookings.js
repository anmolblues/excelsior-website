// routes/bookings.js
const express = require('express');
const { readTable, writeTable, nextId } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { sendAdminNotice } = require('../mailer');
const { isParentOf, studentsForUser } = require('../family');

const router = express.Router();

// POST /api/bookings — enroll in a class (must be logged in)
// body: either { classId, studentId, studentGrade, studentAge, notes } to
// enroll a previously-saved student, or { classId, studentName,
// studentGrade, studentAge, notes } to enroll a new one — which is
// auto-saved to the students table (see db.js) so it shows up as a
// pickable option next time, on this class or any other. Mirrors
// routes/events.js's registration handler: a grade is required either
// way (even a saved student whose profile doesn't have one yet needs one
// supplied here), and that grade (and age, if given) is written back onto
// the student's saved profile so it stays current.
// Parents can't enroll themselves right now: the admin enrolls students
// (admin panel > Attendance & Reports > Enroll a student). Set to true to
// let parents enroll online again (also update public/app.js and
// public/portal.html, which point parents to "contact us" instead).
const PARENT_ENROLLMENT_OPEN = false;

router.post('/', requireAuth, (req, res) => {
  if (!PARENT_ENROLLMENT_OPEN && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Online enrollment is closed for now. Please contact us and we will enroll your child.' });
  }
  const { classId, studentId, studentName, studentGrade, studentAge, notes } = req.body;

  if (!classId) {
    return res.status(400).json({ error: 'classId is required.' });
  }

  const classes = readTable('classes');
  const cls = classes.find(c => c.id === parseInt(classId, 10));
  if (!cls) return res.status(404).json({ error: 'Class not found.' });

  const students = readTable('students');
  let student;
  let studentsChanged = false;
  const trimmedGrade = (studentGrade || '').trim();
  let ageNum = null;
  if (studentAge != null && studentAge !== '') {
    ageNum = Number(studentAge);
    if (Number.isNaN(ageNum)) {
      return res.status(400).json({ error: "Student's age must be a number." });
    }
  }

  if (studentId) {
    const idx = students.findIndex(s => s.id === parseInt(studentId, 10) && isParentOf(s, req.user.id));
    if (idx === -1) {
      return res.status(404).json({ error: 'That student was not found on your account.' });
    }
    student = students[idx];
    const updates = {};
    if (trimmedGrade && trimmedGrade !== student.grade) updates.grade = trimmedGrade;
    if (ageNum != null && ageNum !== student.age) updates.age = ageNum;
    if (Object.keys(updates).length) {
      student = { ...student, ...updates };
      students[idx] = student;
      studentsChanged = true;
    }
    if (!student.grade) {
      return res.status(400).json({ error: "This student needs a grade — please select one." });
    }
  } else {
    const trimmedName = (studentName || '').trim();
    if (!trimmedName || !trimmedGrade) {
      return res.status(400).json({ error: 'Student name and grade are required.' });
    }
    student = {
      id: nextId('students'),
      userId: req.user.id,
      name: trimmedName,
      grade: trimmedGrade,
      age: ageNum,
      notes: '',
      createdAt: new Date().toISOString(),
    };
    students.push(student);
    studentsChanged = true;
  }

  if (studentsChanged) writeTable('students', students);

  const bookings = readTable('bookings');

  // Check capacity
  const activeBookings = bookings.filter(b => b.classId === cls.id && b.status !== 'cancelled');
  if (activeBookings.length >= cls.capacity) {
    return res.status(409).json({ error: 'Sorry, this class is full.' });
  }

  // Avoid double-booking the same child for the same class — prefer
  // matching by studentId (whichever parent booked it), falling back to a
  // name match for legacy bookings made before studentId existed.
  const duplicate = bookings.find(b =>
    b.classId === cls.id &&
    b.status !== 'cancelled' &&
    (b.studentId != null
      ? b.studentId === student.id
      : b.userId === req.user.id && b.studentName.toLowerCase() === student.name.toLowerCase())
  );
  if (duplicate) {
    return res.status(409).json({ error: `${student.name} is already enrolled in this class.` });
  }

  const newBooking = {
    id: nextId('bookings'),
    classId: cls.id,
    userId: req.user.id,
    studentId: student.id,
    studentName: student.name,
    studentGrade: student.grade,
    studentAge: student.age,
    notes: notes || '',
    status: 'confirmed',
    createdAt: new Date().toISOString(),
  };

  bookings.push(newBooking);
  writeTable('bookings', bookings);

  res.status(201).json({ booking: newBooking, class: cls });

  // Alert the center's inbox about the new booking (fire-and-forget; never affects the response).
  const parent = readTable('users').find(u => u.id === req.user.id) || {};
  const spotsLeft = Math.max(0, cls.capacity - (activeBookings.length + 1));
  sendAdminNotice({
    subject: `New class booking: ${student.name} → ${cls.title}`,
    text:
      `A class was just booked on the website.\n\n` +
      `Class: ${cls.title}${cls.schedule ? ` (${cls.schedule})` : ''}\n` +
      `Student: ${student.name}, Grade ${student.grade}${student.age != null ? `, age ${student.age}` : ''}\n` +
      `Parent/guardian: ${parent.name || '—'} <${parent.email || '—'}>\n` +
      `Notes: ${newBooking.notes || '—'}\n` +
      `Spots left in this class: ${spotsLeft} of ${cls.capacity}\n` +
      `Booking #${newBooking.id}\n`,
    replyTo: parent.email,
  });
});

// GET /api/bookings/me — the current user's bookings plus any booking for
// one of their children (incl. children linked to them as a second
// parent), with class details attached
router.get('/me', requireAuth, (req, res) => {
  const myStudentIds = new Set(studentsForUser(req.user.id).map(s => s.id));
  const bookings = readTable('bookings').filter(b =>
    b.userId === req.user.id || (b.studentId != null && myStudentIds.has(b.studentId)));
  const classes = readTable('classes');

  const enriched = bookings.map(b => ({
    ...b,
    class: classes.find(c => c.id === b.classId) || null,
  }));

  res.json({ bookings: enriched });
});

// DELETE /api/bookings/:id — cancel a booking (admin only; parents can't
// cancel themselves, they contact the center)
router.delete('/:id', requireAdmin, (req, res) => {
  const bookings = readTable('bookings');
  const idx = bookings.findIndex(b => b.id === parseInt(req.params.id, 10));
  if (idx === -1) return res.status(404).json({ error: 'Booking not found.' });

  const booking = bookings[idx];
  booking.status = 'cancelled';
  bookings[idx] = booking;
  writeTable('bookings', bookings);
  res.json({ ok: true });
});

// GET /api/bookings — admin view of all bookings
router.get('/', requireAdmin, (req, res) => {
  const bookings = readTable('bookings');
  const classes = readTable('classes');
  const users = readTable('users');

  const enriched = bookings.map(b => ({
    ...b,
    class: classes.find(c => c.id === b.classId) || null,
    parent: (() => {
      const u = users.find(u => u.id === b.userId);
      return u ? { id: u.id, name: u.name, email: u.email } : null;
    })(),
  }));

  res.json({ bookings: enriched });
});

module.exports = router;
