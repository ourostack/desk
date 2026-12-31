# Marrowby

The web app for plot holders at the Marrow Lane site.

## Running it

    npm install
    SESSION_KEY=anything npm start

It opens on http://localhost:4020. The database is created in `marrowby.db`
the first time it starts.

Without `SMTP_URL` set, emails are printed to the terminal.

## Members and notices

There's no sign-up page. Tamsin adds people to the `members` table when they
take on a plot, and sends them their sign-in link (`/sign-in/<token>`). She
adds notices to the `notices` table the same way.
