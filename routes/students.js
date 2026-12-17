// routes/students.js
//
// A parent's children ("students"), managed from the "My Students" UI.
// This is deliberately light (see db.js for the fuller note): a student
// record just holds the reusable identity info — name, grade, age — so a
// parent doesn't have to retype it on every class enrollment or event
// registration. It IS wired into bookings/eventRegistrations (see
// routes/bookings.js and routes/events.js): those accept either an
// existing studentId from here, or new-student fields that get auto-saved
// into this table on the fly (and linked via the same studentId column).
const express = require('express');
const { readTable, writeTable, nextId } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { parentIdsOf, isParentOf, studentsForUser } = require('../family');

const router = express.Router();

// GET /api/students — admin-only: every student across every parent
// account, enriched with who the parent is (mirrors the pattern used for
// GET /api/bookings and GET /api/events/registrations).
router.get('/', requireAdmin, (req, res) => {
  const students = readTable('students');
  const users = readTable('users');
  const links = readTable('studentParents');
  const enriched = students
    .map((s) => ({
      ...s,
      parent: (() => {
        const u = users.find((u) => u.id === s.userId);
        return u ? { id: u.id, name: u.name, email: u.email } : null;
      })(),
      // Main parent first, then any linked parents (admin-linked only).
      parents: parentIdsOf(s, links)
        .map((id) => users.find((u) => u.id === id))
        .filter(Boolean)
        .map((u) => ({ id: u.id, name: u.name, email: u.email, primary: u.id === s.userId })),
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json({ students: enriched });
});

// GET /api/students/me — the current user's own children, including any
// an admin has linked them to as a second parent
router.get('/me', requireAuth, (req, res) => {
  const students = studentsForUser(req.user.id)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  res.json({ students });
});

// POST /api/students — add a child to the current (parent) account
router.post('/', requireAuth, (req, res) => {
  const name = (req.body.name || '').trim();
  const grade = (req.body.grade || '').trim();
  const age = req.body.age != null && req.body.age !== '' ? Number(req.body.age) : null;
  const notes = (req.body.notes || '').trim();

  if (!name) {
    return res.status(400).json({ error: "Student's name is required." });
  }

  const students = readTable('students');
  const newStudent = {
    id: nextId('students'),
    userId: req.user.id,
    name,
    grade,
    age,
    notes,
    createdAt: new Date().toISOString(),
  };
  students.push(newStudent);
  writeTable('students', students);

  res.status(201).json({ student: newStudent });
});

// POST /api/students/admin — admin-only: add a child to ANY parent
// account (picked from a dropdown in the admin console), not just the
// account making the request.
router.post('/admin', requireAdmin, (req, res) => {
  const userId = parseInt(req.body.userId, 10);
  const name = (req.body.name || '').trim();
  const grade = (req.body.grade || '').trim();
  const age = req.body.age != null && req.body.age !== '' ? Number(req.body.age) : null;
  const notes = (req.body.notes || '').trim();

  if (!userId) {
    return res.status(400).json({ error: 'A parent account is required.' });
  }
  if (!name) {
    return res.status(400).json({ error: "Student's name is required." });
  }

  const parent = readTable('users').find((u) => u.id === userId);
  if (!parent) {
    return res.status(404).json({ error: 'That parent account was not found.' });
  }

  const students = readTable('students');
  const newStudent = {
    id: nextId('students'),
    userId,
    name,
    grade,
    age,
    notes,
    createdAt: new Date().toISOString(),
  };
  students.push(newStudent);
  writeTable('students', students);

  res.status(201).json({ student: newStudent });
});

// PUT /api/students/:id — edit a child (the owning parent, or an admin).
// An admin may also reassign which parent a student belongs to by
// passing userId — a parent editing their own student cannot.
router.put('/:id', requireAuth, (req, res) => {
  const students = readTable('students');
  const idx = students.findIndex((s) => s.id === parseInt(req.params.id, 10));
  if (idx === -1) return res.status(404).json({ error: 'Student not found.' });

  const student = students[idx];
  const isAdmin = req.user.role === 'admin';
  if (!isParentOf(student, req.user.id) && !isAdmin) {
    return res.status(403).json({ error: 'You can only edit your own students.' });
  }

  const name = req.body.name != null ? req.body.name.trim() : student.name;
  if (!name) {
    return res.status(400).json({ error: "Student's name is required." });
  }

  let userId = student.userId;
  if (isAdmin && req.body.userId != null) {
    const newUserId = parseInt(req.body.userId, 10);
    const parent = readTable('users').find((u) => u.id === newUserId);
    if (!parent) {
      return res.status(404).json({ error: 'That parent account was not found.' });
    }
    userId = newUserId;
  }
  if (userId !== student.userId) {
    // The new main parent may have been a linked parent: drop that link.
    const links = readTable('studentParents');
    const rest = links.filter((l) => !(l.studentId === student.id && l.userId === userId));
    if (rest.length !== links.length) writeTable('studentParents', rest);
  }

  students[idx] = {
    ...student,
    userId,
    name,
    grade: req.body.grade != null ? req.body.grade.trim() : student.grade,
    age: req.body.age != null && req.body.age !== '' ? Number(req.body.age) : (req.body.age === '' ? null : student.age),
    notes: req.body.notes != null ? req.body.notes.trim() : student.notes,
  };
  writeTable('students', students);

  res.json({ student: students[idx] });
});

// DELETE /api/students/:id — remove a child (the owning parent, or an
// admin). This only removes the reusable profile — it doesn't touch any
// past booking or registration, which keep their own
// studentName/studentAge/studentGrade regardless (those are never wired
// to a live student record today).
router.delete('/:id', requireAuth, (req, res) => {
  const students = readTable('students');
  const idx = students.findIndex((s) => s.id === parseInt(req.params.id, 10));
  if (idx === -1) return res.status(404).json({ error: 'Student not found.' });

  const student = students[idx];
  if (student.userId !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'You can only remove your own students.' });
  }

  students.splice(idx, 1);
  writeTable('students', students);
  const links = readTable('studentParents');
  if (links.some((l) => l.studentId === student.id)) {
    writeTable('studentParents', links.filter((l) => l.studentId !== student.id));
  }

  res.json({ ok: true });
});

// POST /api/students/:id/parents — admin-only: link another parent account
// to a student (e.g. a second parent). body: { userId }. The linked parent
// sees the child in My Children / Parent Portal and My Bookings.
router.post('/:id/parents', requireAdmin, (req, res) => {
  const student = readTable('students').find((s) => s.id === parseInt(req.params.id, 10));
  if (!student) return res.status(404).json({ error: 'Student not found.' });

  const userId = parseInt(req.body.userId, 10);
  const parent = readTable('users').find((u) => u.id === userId);
  if (!parent) return res.status(404).json({ error: 'That parent account was not found.' });

  const links = readTable('studentParents');
  if (isParentOf(student, userId, links)) {
    return res.status(409).json({ error: `${parent.name} is already a parent of ${student.name}.` });
  }
  links.push({ id: nextId('studentParents'), studentId: student.id, userId, createdAt: new Date().toISOString() });
  writeTable('studentParents', links);
  res.status(201).json({ ok: true });
});

// DELETE /api/students/:id/parents/:userId — admin-only: unlink a parent.
// The main parent (students.userId) can't be removed this way; to change
// who that is, edit the student and pick a different parent account.
router.delete('/:id/parents/:userId', requireAdmin, (req, res) => {
  const student = readTable('students').find((s) => s.id === parseInt(req.params.id, 10));
  if (!student) return res.status(404).json({ error: 'Student not found.' });
  const userId = parseInt(req.params.userId, 10);
  if (userId === student.userId) {
    return res.status(400).json({ error: "The main parent can't be removed. Edit the student to change the main parent." });
  }
  const links = readTable('studentParents');
  const rest = links.filter((l) => !(l.studentId === student.id && l.userId === userId));
  if (rest.length === links.length) return res.status(404).json({ error: 'That parent is not linked to this student.' });
  writeTable('studentParents', rest);
  res.json({ ok: true });
});

module.exports = router;
