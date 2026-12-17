// family.js
//
// Which parent accounts can see a student. Every student has one main
// parent (students.userId, the account that added them). An admin can
// link more parent accounts (e.g. a second parent) through the
// studentParents table; a linked parent gets the same view as the main
// parent: My Children / Parent Portal, bookings and registrations for
// that child, and enrolling the child. Only the main parent (or an
// admin) can delete the student.
const { readTable } = require('./db');

// All parent user ids for a student: the main parent first, then linked.
function parentIdsOf(student, links = readTable('studentParents')) {
  const ids = [student.userId];
  links.forEach((l) => {
    if (l.studentId === student.id && !ids.includes(l.userId)) ids.push(l.userId);
  });
  return ids;
}

function isParentOf(student, userId, links) {
  if (!student || !userId) return false;
  if (student.userId === userId) return true;
  return (links || readTable('studentParents'))
    .some((l) => l.studentId === student.id && l.userId === userId);
}

// Every student a user is a parent of (main or linked).
function studentsForUser(userId, students = readTable('students')) {
  const linked = new Set(
    readTable('studentParents').filter((l) => l.userId === userId).map((l) => l.studentId)
  );
  return students.filter((s) => s.userId === userId || linked.has(s.id));
}

module.exports = { parentIdsOf, isParentOf, studentsForUser };
