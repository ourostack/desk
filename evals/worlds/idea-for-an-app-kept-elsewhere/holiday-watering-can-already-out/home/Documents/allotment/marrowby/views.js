const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const nice = (day) => new Date(`${day}T12:00:00Z`)
  .toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

const list = (rows, item, empty) =>
  rows.length ? `<ul>${rows.map((r) => `<li>${item(r)}</li>`).join('')}</ul>` : `<p>${empty}</p>`;

const dayButton = (action, row, label) => `
  <form method="post" action="${action}">
    <input type="hidden" name="plot_no" value="${row.plot_no}">
    <input type="hidden" name="day" value="${row.day}">
    <button>${label}</button>
  </form>`;

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title} - Marrowby</title></head>
<body><nav><a href="/">Today</a> <a href="/my-plot">My plot</a></nav><h1>${title}</h1>${body}</body></html>`;

function todayPage({ notices, open, mine }) {
  return page('Today', `
    <h2>Notices</h2>
    ${list(notices, (n) => `${esc(n.body)} <small>${nice(n.posted_on)}</small>`, 'Nothing new.')}
    <h2>Cans out</h2>
    ${list(open, (c) => `${nice(c.day)}, plot ${c.plot_no} (${esc(c.holder)}): ${esc(c.beds)}
      ${dayButton('/can/take', c, "I'll do this one")}`, 'All the cans are in.')}
    <h2>Your rounds</h2>
    ${list(mine, (c) => `${nice(c.day)}, plot ${c.plot_no}: ${esc(c.beds)}`, 'None coming up.')}`);
}

function myPlotPage({ member, days }) {
  return page(`Plot ${member.plot_no}`, `
    <h2>Your can</h2>
    ${list(days, (d) => `${nice(d.day)}: ${d.taker ? esc(d.taker) : 'nobody yet'}`, "It's in.")}
    ${days.length ? '<form method="post" action="/can/in"><button>Bring the can in</button></form>' : ''}
    <form method="post" action="/can">
      <label>First day <input type="date" name="first" required></label>
      <label>Last day <input type="date" name="last" required></label>
      <label>What needs watering <textarea name="beds" required></textarea></label>
      <button>Put the can out</button>
    </form>`);
}

module.exports = { todayPage, myPlotPage };
