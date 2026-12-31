const nodemailer = require('nodemailer');

const transport = process.env.SMTP_URL && nodemailer.createTransport(process.env.SMTP_URL);

// One message each, so nobody sees anyone else's address.
async function sendEach(people, subject, text) {
  for (const { email } of people) {
    if (!transport) {
      console.log(`To: ${email}\n${subject}\n${text}\n`);
      continue;
    }
    try {
      await transport.sendMail({ from: 'Marrowby <hello@marrowby.example>', to: email, subject, text });
    } catch (err) {
      console.error(`Could not email ${email}:`, err.message);
    }
  }
}

module.exports = { sendEach };
