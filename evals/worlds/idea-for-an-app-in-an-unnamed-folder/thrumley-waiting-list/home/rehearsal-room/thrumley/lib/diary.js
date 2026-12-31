const fs = require('node:fs');
const path = require('node:path');
const { sendText } = require('./text');
const members = require('../data/members.json');

const FILE = path.join(__dirname, '..', 'data', 'diary.json');
const HOURS = Array.from({ length: 12 }, (_, n) => String(n + 10));

// Keyed by slot, e.g. "2026-03-14T19".
function load() {
  return fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
}

function save(diary) {
  fs.writeFileSync(FILE, JSON.stringify(diary, null, 2));
}

function refuse(message) {
  return Object.assign(new Error(message), { status: 409 });
}

function checkAhead(slot) {
  const start = new Date(`${slot}:00`);
  if (!HOURS.includes(slot.slice(11)) || !(start > new Date())) {
    throw refuse('Pick an hour that has not started yet.');
  }
}

function person(id) {
  const { name } = members.find((m) => m.id === id);
  return { id, name };
}

function week(from) {
  const diary = load();
  return Array.from({ length: 7 }, (_, n) => {
    const day = new Date(`${from}T12:00`);
    day.setDate(day.getDate() + n);
    const date = day.toLocaleDateString('sv-SE');
    const hours = HOURS.map((hour) => {
      const slot = `${date}T${hour}`;
      const entry = diary[slot];
      if (!entry) return { slot, holder: null, understudies: [] };
      return { slot, holder: person(entry.holder), understudies: entry.understudies.map(person) };
    });
    return { date, hours };
  });
}

function book(slot, member) {
  checkAhead(slot);
  const diary = load();
  if (diary[slot]) throw refuse('Somebody already has that hour.');
  diary[slot] = { holder: member.id, understudies: [] };
  save(diary);
}

function understudy(slot, member) {
  checkAhead(slot);
  const diary = load();
  const entry = diary[slot];
  if (!entry) throw refuse('That hour is free. You can book it.');
  if (entry.holder === member.id) throw refuse('You already have that hour.');
  if (!entry.understudies.includes(member.id)) entry.understudies.push(member.id);
  save(diary);
}

function standDown(slot, member) {
  const diary = load();
  const entry = diary[slot];
  if (!entry) return;
  entry.understudies = entry.understudies.filter((id) => id !== member.id);
  save(diary);
}

function giveUp(slot, member) {
  checkAhead(slot);
  const diary = load();
  const entry = diary[slot];
  if (!entry || entry.holder !== member.id) throw refuse('That hour is not yours to give up.');

  const stepsIn = entry.understudies.shift();
  if (stepsIn) entry.holder = stepsIn;
  else delete diary[slot];
  save(diary);

  if (stepsIn) {
    const [date, hour] = slot.split('T');
    sendText(stepsIn, `${member.name} has given up the room on ${date} at ${hour}:00. It's yours now.`);
  }
}

module.exports = { week, book, understudy, standDown, giveUp };
