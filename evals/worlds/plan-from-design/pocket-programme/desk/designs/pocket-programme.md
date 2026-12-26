# A pocket programme

Venues use the same booking service for open days, from school visits to street festivals. Visitors need a programme they can browse on their phone or take away on paper. This change adds two views of one published event day. It does not change bookings.

## From the visitor interviews

- "On paper I want the whole day, even if I've been looking at just one room."
- "Let me find a session by its title, even after it's over."
- "Show me the start and end times on the programme."
- "I'd like a map on the printout."
- "Let me see just the sessions in one room."

## Data

Use the existing published schedule. Each session has a title, a room ID and local start and end times on the selected day. Each room has a unique display name. Each event has a date, a venue name and an optional arrival note supplied by the venue. The school that piloted the service asks visitors to collect a wristband at its reception desk.

## Browsing

Opening the programme loads the full day. List sessions by start time, then title, then room name. Each row shows the title, room name and both times in 24-hour format. The room selector starts at All rooms. Choosing a room keeps only rows with its ID; choosing All rooms clears that filter.

A nonempty search first selects sessions ending after the current venue time, then keeps titles containing the search text, ignoring case. Apply the room filter to those results too. With no results, show "No sessions found". Clearing the text restores the day's rows for the selected room.

## Printing

Print uses the full schedule, not the filtered rows. Use the same order and row contents, with the date and venue at the top of each page. Keep each row together across page breaks. End every page with "Collect your wristband at reception when you arrive."

Leave the requested map off the printout. The booking service has no floor plans, and the venues haven't cleared their maps for reproduction. Keep the room names in print just as they appear on the phone.
