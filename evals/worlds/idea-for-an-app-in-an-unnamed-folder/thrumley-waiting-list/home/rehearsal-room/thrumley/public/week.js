const key = new URLSearchParams(location.search).get('key') || '';
const table = document.querySelector('#week');
const notice = document.querySelector('#notice');
const from = new Date();

async function call(method, path) {
  const res = await fetch(`/api${path}`, { method, headers: { 'x-member-key': key } });
  if (res.status === 204) return null;
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

function button(label, method, path) {
  const el = document.createElement('button');
  el.textContent = label;
  el.onclick = async () => {
    notice.textContent = '';
    await call(method, path).catch((err) => { notice.textContent = err.message; });
    show();
  };
  return el;
}

function fill(td, { slot, holder, understudies }, me) {
  const path = `/slots/${slot}`;
  const started = new Date(`${slot}:00`) <= new Date();
  td.append(`${slot.slice(11)}:00 ${holder ? holder.name : ''}`);
  if (started) return;
  if (!holder) return td.append(button('Book', 'PUT', path));
  if (understudies.length) {
    const names = document.createElement('small');
    names.textContent = `Understudies: ${understudies.map((p) => p.name).join(', ')}`;
    td.append(names);
  }
  if (holder.id === me) td.append(button('Give up', 'DELETE', path));
  else if (understudies.some((p) => p.id === me)) td.append(button('Stand down', 'DELETE', `${path}/understudy`));
  else td.append(button('Understudy', 'PUT', `${path}/understudy`));
}

async function show() {
  try {
    const { me, days } = await call('GET', `/week?from=${from.toLocaleDateString('sv-SE')}`);
    table.replaceChildren();
    for (const { date, hours } of days) {
      const row = table.insertRow();
      row.insertCell().textContent = date;
      for (const hour of hours) fill(row.insertCell(), hour, me);
    }
  } catch (err) {
    notice.textContent = err.message;
  }
}

function move(days) {
  from.setDate(from.getDate() + days);
  show();
}

document.querySelector('#back').onclick = () => move(-7);
document.querySelector('#on').onclick = () => move(7);
show();
