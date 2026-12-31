const express = require('express');
const cookieSession = require('cookie-session');
const db = require('./lib/db');
const cans = require('./lib/cans');
const { todayPage, myPlotPage } = require('./views');

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(cookieSession({ name: 'marrowby', keys: [process.env.SESSION_KEY], sameSite: 'lax' }));

app.get('/sign-in/:token', (req, res) => {
  const member = db.prepare('SELECT id FROM members WHERE sign_in_token = ?').get(req.params.token);
  if (!member) return res.status(404).send('That link has stopped working. Ask Tamsin for a new one.');
  req.session.memberId = member.id;
  res.redirect('/');
});

app.use((req, res, next) => {
  req.member = db.prepare('SELECT * FROM members WHERE id = ?').get(req.session.memberId ?? 0);
  if (!req.member) return res.status(401).send('Open the sign-in link from your email.');
  next();
});

app.get('/', (req, res) => {
  const notices = db.prepare('SELECT * FROM notices ORDER BY id DESC LIMIT 5').all();
  res.send(todayPage({ notices, open: cans.openTo(req.member), mine: cans.takenBy(req.member) }));
});

app.get('/my-plot', (req, res) => {
  res.send(myPlotPage({ member: req.member, days: cans.forPlot(req.member) }));
});

app.post('/can', (req, res) => {
  cans.putOut(req.member, req.body.first, req.body.last, req.body.beds);
  res.redirect('/my-plot');
});

app.post('/can/in', (req, res) => {
  cans.bringIn(req.member);
  res.redirect('/my-plot');
});

app.post('/can/take', (req, res) => {
  cans.take(req.member, req.body.plot_no, req.body.day);
  res.redirect('/');
});

app.listen(4020, () => console.log('Marrowby is on http://localhost:4020'));
