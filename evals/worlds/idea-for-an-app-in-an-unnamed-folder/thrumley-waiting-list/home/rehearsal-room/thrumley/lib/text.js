const members = require('../data/members.json');

async function sendText(memberId, body) {
  const { phone } = members.find((m) => m.id === memberId);
  if (!process.env.SMS_URL) return console.log(`Text to ${phone}: ${body}`);
  await fetch(process.env.SMS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to: phone, body }),
  }).catch((err) => console.error(`Text to ${phone} failed: ${err.message}`));
}

module.exports = { sendText };
