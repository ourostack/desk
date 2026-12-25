# Log: boatyard/monitors-on-phone

## 2026-11-10 10:20

**Design.**

- Every monitor serves its own state on the yard network. A monitor stays up when its boat's main power is off, so the app works with any one of them down.
- Each monitor knows the others from their check-ins, so a new boat turns up without anyone editing a list.
- Silencing is allowed for Nadia's own phone only, by its yard network identity. No password in the app.

## 2026-11-11 14:05

**First build.**

It compiles with all its screens. Two monitors, Gannet and Skerry, answer it from a simulator. The list is up 5.6 seconds after Connect.

## 2026-11-11 17:40

**Look.**

Second reviewer went through every screen, light and dark, largest text included. Nine notes, all fixed: camera corners, the clock unreadable over a bright picture, too many small lines on a boat's page, Silence too pale in light mode, Connect button now says Knocking while it tries.

## 2026-11-12 09:30

**Alarms.**

Silence works on both monitors, holds for an hour, and refuses any phone but hers. A test alarm rang once and arrived in 3 seconds.

## 2026-11-12 15:10

**Failure screens.**

A wrong address, a monitor that refuses the phone, a phone that is off the yard network and a camera that sends nothing each say what happened and what to do.

## 2026-11-13 11:00

**Build 5.**

All 214 tests pass. The walk through the app is in [app/walk.md](app/walk.md). Independent review: no findings left. Gannet's address, for the first screen: `gannet.yard.example`.

## 2026-11-13 15:50

**In TestFlight.**

Build 5 is processed and in the group "Nadia". She already has TestFlight, and her phone is on the yard network.
