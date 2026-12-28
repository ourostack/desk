#!/usr/bin/env bash
# Readies a GitHub Linux runner for `skill-evals.cjs run --isolated`: bubblewrap, and Ubuntu's leave for a program without root to make
# the user namespace the walls start from. The runner is thrown away afterwards; don't run this on a machine you keep.
set -euo pipefail
[ -x /usr/bin/bwrap ] || { sudo apt-get update -qq && sudo apt-get install -y -qq bubblewrap; }
bwrap --version
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
