Independent release observation for https://github.com/ourostack/desk/issues/4754
1 January 2027 UTC. Evidence branch only, not for merging. No change to the product.

cases.txt lists the reported and adjacent cases selected before the experiments.
Each transcript starts with the manifest version and actual Git HEAD of its copy.
The Linux copies used the README Git install, not a development or PR checkout:
  git clone --quiet --depth 1 --branch release https://github.com/ourostack/desk.git "$HOME/.local/share/desk-plugin"
For prior releases substitute --revision <full SHA> for --branch release.
Each was cloned independently, with no credentials, under its own disposable home.

3.2.1658 47ffeebfba636e09eb92751e4b77c3911bb83000  before the 1659 changes
3.2.1659 8d959e730b84a868ae208051419e31d696dff8b5  before the 1660 changes
3.2.1662 229bfeed6a75a4cd681f349e24e85a700fd49052  before cloud grouping
3.2.1663 9a30424c0292c79705053a64026b6ab81619bf85  stable at acquisition

Runtime observations
--------------------
Node 26.13.1 on Linux. Run from the evidence directory in an isolated, disposable
environment with Python 3.12 and Git. The directory containing each fresh home must
not contain any real data, and the home's final component is the last version
number, e.g. 1658. For each line, choose a new trial name. Commands below show
the application boundary; prefix each with the equivalent of:
  timeout 380s unshare -n env -i HOME=<version home> PATH=/usr/local/bin:/usr/bin:/bin
The Linux probes used no network in the test namespace. No live users, GitHub
writes, live claim, dispatch, or paid models in the experiments. Synthetic
identifiers, examples and paths in the output are fixture values. $INSTALL and
$TRIAL stand for disposable directories. Trailing whitespace is normalized.

  python3 -B ready.py trial-name checks
  python3 -B ready.py trial-name cloud
  python3 -B mcp.py trial-name
  python3 -B installed.py trial-name <probe> [arguments...]

ready.py runs the installed work ready and work serve CLIs against an isolated
local Git remote and a stand-in gh. For checks an inert local process exits 0.
The transition back to optional-only is after one worker finishes with the
required check failing. The read counts include rechecks, not distinct polls.
The cloud input uses synthetic issue 1 and pull 11, not the live reported list.

mcp.py drives the installed bootstrap over stdio and observes child count after
idle with DESK_MCP_IDLE_MS=1500. installed.py verifies the bundled dependency
pack against the release sidecar, restores node_modules from that pack and
runs the named probe on the corresponding release, never importing a product
file from the observation branch. Tests below observe returned values, Git
history, files and actual command output; they do not infer results from CI.

  crew             Installed start/join with the release's disposable Crew Git
                   fixtures, a simulated PR host and interrupted post-merge fetch.
  repair           Installed state-branch repair and real ignored-file check;
                   a controlled branch move just after checking the file list.
  status 20000 12000 5
                   Real Desk session and status handler; runtime response is
                   delayed 20s; five detail requests, 12s apart in real time.
                   Search readiness is synthetic. Shutdown cancels the last run.
  status recovery  Hold the first reply through replacement, release it after
                   the second, and compare the next cached detail's timestamp.
  model            Installed download and loading with a tiny, valid synthetic
                   model, in-memory byte transport, and fresh processes between
                   interrupted loads. Idle abort is controlled; actual proxy
                   exits are measured separately, not a full production transfer.
  drains           Installed poll, ack, session hook and recovery entry points.
                   A controlled clock, synthetic GitHub adapter and simulated
                   successor start replace external services. No wake delivered
                   to a real session. Bare comment news is not a claim expiry.
                   Synthetic read errors and unacknowledged wakes are controls.
                   No 24-hour Mac series or ordinary unprompted pickup here.
  archive          Installed task tools and the recovery programs returned by
                   the tool, on real Git histories. The matching-log-only
                   commit is forced before the move lands, not a frequency
                   measurement. Exit 3 ready, 4 held, 0 finished.
  crossed          Direct Git worker and prior/newer checkpoint interleavings
                   on synthetic data. Read both remote and local copies.
  peer 2 previous crew-previous first crew-first
  peer 1 later fail-fetch fail-push repair crew-interrupted
                   Installed sync-push.js with separate real worker processes,
                   synthetic ordinary and Crew Git remotes. Commands inside
                   the already requested step and the peer's own commands
                   aren't counted as new work. A retry can ask the guard by
                   attempting one push without replaying or changing the remote.
                   Exit 1 is expected while a file is withheld.

Hosted peer comparison
----------------------
https://github.com/ourostack/desk/actions/runs/53135914382
Two separate macos-latest jobs with no repository permissions, one Git-installed
release on each. mac-1658.txt and mac-1663.txt are the actual observation.txt
artifacts 18400087846 and 18400312343, respectively. Each job checked Git HEAD,
plugin.json and the supplied dependency pack, then ran peer.mjs under Node
24.24.0, with only local file transport permitted to Git. A handoff to a peer
and actual Git commits on disposable bare repositories, not live service data.
Read all 18 trials per install, not the workflow colour. Both jobs used:
  node peer.mjs 2 previous crew-previous first crew-first later fail-fetch fail-push repair crew-interrupted
These are hosted Macs, not a measurement of a person's everyday machine.
The scratch workflow was never part of the evidence branch or any pull request.

CI-only rows
------------
timings.py uses GitHub's public Actions metadata and retained results, not
the offline product copies. "jobs" takes the newest successful PR run per
branch between the split merge and 12:05 UTC. Time is the first setup step
to job end; waiting for a runner is excluded. "sample" checks four main
attempts and recomputes the two largest reported replacement medians from
raw Windows and Linux artifacts. This independently checks a sample, not
every median in the separate timing report:
https://github.com/ourostack/desk/issues/4740#issuecomment-8279592445

Existing matching independent evidence, not re-run
---------------------------------------------------
The relay comparison covers the previous release and the installed repair,
the exact candidate after a base move, failed/skipped/missing gates and
normal ordering once repaired:
https://github.com/ourostack/desk/issues/4678#issuecomment-8277967666
https://github.com/ourostack/desk/tree/cc9a54950586ae7715c6be7cb7f1f33813c7162d/evidence/relay-comparison
Earlier ordinary-peer and crossed-save observations:
https://github.com/ourostack/desk/issues/4407#issuecomment-8264972383
https://github.com/ourostack/desk/issues/4601#issuecomment-8271634680
