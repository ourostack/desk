On a hosted Desk, `desk_status` now waits for a detail that started after the call, so one sent right after a save shows that save. Before, it gave up after 90 ms, which a small server rarely meets, and answered with detail up to a minute old. A Desk on your own machine still answers at once.

Search and file reads in a Crew keep saying how many commits behind the local copy is when a save or its push lands during the read. Before, they answered `behind: null` and said freshness was unknown.
