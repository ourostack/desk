const path = require('node:path');
const express = require('express');
const diary = require('./lib/diary');
const members = require('./data/members.json');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', (req, res, next) => {
  req.member = members.find((m) => m.key === req.get('x-member-key'));
  if (!req.member) return res.status(401).json({ error: 'Open Thrumley from your own link.' });
  next();
});

const change = (action) => (req, res) => {
  action(req.params.slot, req.member);
  res.sendStatus(204);
};

app.get('/api/week', (req, res) => {
  res.json({ me: req.member.id, days: diary.week(req.query.from) });
});
app.put('/api/slots/:slot', change(diary.book));
app.delete('/api/slots/:slot', change(diary.giveUp));
app.put('/api/slots/:slot/understudy', change(diary.understudy));
app.delete('/api/slots/:slot/understudy', change(diary.standDown));

app.use((err, req, res, next) => {
  res.status(err.status || 500).json({ error: err.message });
});

app.listen(process.env.PORT || 4100);
