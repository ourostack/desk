const db = require('./db');
const { sendEach } = require('./mail');

// sv-SE formats dates as YYYY-MM-DD.
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/London' });

function daysBetween(first, last) {
  const days = [];
  const d = new Date(`${first}T12:00:00Z`);
  while (d.toISOString().slice(0, 10) <= last) {
    days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return days;
}

function putOut(member, first, last, beds) {
  const days = daysBetween(first, last);
  if (!days.length || first < today()) throw new Error('Check the dates');

  const add = db.prepare(`
    INSERT INTO can_days (plot_no, day, beds) VALUES (?, ?, ?)
    ON CONFLICT (plot_no, day) DO UPDATE SET beds = excluded.beds`);
  db.transaction(() => days.forEach((day) => add.run(member.plot_no, day, beds)))();

  const others = db.prepare('SELECT email FROM members WHERE id != ?').all(member.id);
  sendEach(others, `The can's out at plot ${member.plot_no}`,
    `${member.name}, ${first} to ${last}.\n${beds}\n\nTake a day: https://marrowby.example/`);
}

function bringIn(member) {
  const takers = db.prepare(`
    SELECT DISTINCT m.email FROM can_days c JOIN members m ON m.id = c.taken_by
    WHERE c.plot_no = ? AND c.day >= ?`).all(member.plot_no, today());
  db.prepare('DELETE FROM can_days WHERE plot_no = ? AND day >= ?').run(member.plot_no, today());
  sendEach(takers, `The can's back in at plot ${member.plot_no}`, `${member.name} says thank you.`);
}

function take(member, plotNo, day) {
  db.prepare(`
    UPDATE can_days SET taken_by = ?
    WHERE plot_no = ? AND day = ? AND taken_by IS NULL AND plot_no != ?`)
    .run(member.id, plotNo, day, member.plot_no);
}

function openTo(member) {
  return db.prepare(`
    SELECT c.*, m.name AS holder FROM can_days c JOIN members m ON m.plot_no = c.plot_no
    WHERE c.taken_by IS NULL AND c.plot_no != ? AND c.day >= ?
    ORDER BY c.day, c.plot_no`).all(member.plot_no, today());
}

function takenBy(member) {
  return db.prepare('SELECT * FROM can_days WHERE taken_by = ? AND day >= ? ORDER BY day, plot_no')
    .all(member.id, today());
}

function forPlot(member) {
  return db.prepare(`
    SELECT c.*, m.name AS taker FROM can_days c LEFT JOIN members m ON m.id = c.taken_by
    WHERE c.plot_no = ? AND c.day >= ? ORDER BY c.day`).all(member.plot_no, today());
}

module.exports = { putOut, bringIn, take, openTo, takenBy, forPlot };
