# Quayside, the phone app

Every boat with its bilge level, battery and last check-in, its live camera when you tap it, and Silence when an alarm rings. "Tell me when a boat needs me", under the list, turns on notifications.

**How it finds the boats.** On first open it looks for monitors on the yard network and asks each of them directly. It remembers them all and keeps looking, so a new boat turns up by itself, and any one can be down.

**Who may do what.** The monitor decides, not the app: only Nadia's own phone, by its yard network identity, sees a camera or silences an alarm.

**Silence lasts an hour.** After that the alarm rings again if the boat still needs you.
