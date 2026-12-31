# Thrumley

Booking page for the rehearsal room behind the Cobden Street hall. One room, by the hour, 10am to 10pm.

    npm install
    npm start

Then open http://localhost:4100/?key=… with a member's key from `data/members.json`. Every member has their own link.

- Bookings are kept in `data/diary.json`, which is created the first time somebody books.
- Texts go out through the gateway at `SMS_URL`. Without it they are written to the console.
