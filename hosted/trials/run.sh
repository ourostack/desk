#!/usr/bin/env bash
# Trials for hosted Desk without internet, on made-up desks (for a CI machine with Docker): one person's container gets 1 GiB, a small share of
# a processor and one network, whose only other member is the Git exit.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
docker build -q -f hosted/Dockerfile -t trial .
docker network create --internal person
docker network create outside

seed() { # seed <folder> <repository> <notes>
  git init -q -b main "$1/$2"
  (
    cd "$1/$2"
    git config user.name "Made Up"
    git config user.email a@example.com
    mkdir -p _meta notes
    echo '.state/' > .gitignore
    echo '# My desk' > README.md
    touch _meta/.gitkeep notes/.gitkeep
    node -e '
      const { mkdirSync, writeFileSync } = require("node:fs");
      const words = "boiler invoice garden trip kettle school recipe passport window ladder dentist parcel".split(" ");
      for (let i = 0; i < Number(process.argv[1]); i += 1) {
        const dir = `home/thing-${i % 200}`;
        mkdirSync(dir, { recursive: true });
        writeFileSync(`${dir}/note-${i}.md`, `# Note ${i}\n\n${Array.from({ length: 800 }, (_, w) => words[(i * 7 + w * w) % words.length] + ((i + w) % 97)).join(" ")}\n`);
      }' "$3"
    git add -A
    git commit -qm "Start"
  )
  git clone -q --bare "$1/$2" "$1/repos/$2.git"
  git -C "$1/repos/$2.git" config http.receivepack true
  git -C "$1/repos/$2.git" config uploadpack.allowFilter true
}

serve() { # serve <role> <docker options>
  docker run -d --user root --network outside --entrypoint node -v "$PWD/hosted:/trial/hosted:ro" "${@:2}" trial /trial/hosted/trials/servers.mjs "$1"
}

person() { # person <part> <chats>
  docker run --rm --init --network person --memory 1g --memory-swap 1g --cpus "$cpus" --entrypoint node -v "$PWD/hosted/trials/desk.mjs:/trial/desk.mjs:ro" trial /trial/desk.mjs "$@"
}

trial() { # trial <part> <notes> <chats>
  local work store exit failed=0
  work=$(mktemp -d)
  mkdir "$work/repos"
  seed "$work" desk-a "$2"
  seed "$work" desk-b 1
  chmod -R a+rwX "$work"
  store=$(serve store --network-alias store -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e 'GIT_CONFIG_VALUE_0=*' -v "$work/repos:/repos")
  exit=$(serve exit)
  docker network connect --alias desk.internal person "$exit"
  sleep 2
  echo "== $1: $2 notes, $3 chats, $(du -sh "$work/repos/desk-a.git" | cut -f1) on the server"
  person "$1" "$3" || failed=1
  person again || failed=1
  docker logs "$store" 2>&1 | tail -5
  docker logs "$exit" 2>&1 | tail -5
  docker stop -t 1 "$store" "$exit"
  return "$failed"
}

result=0
for cpus in 0.25 0.5; do
  echo "== $cpus of a processor"
  trial blank 0 1 || result=1
  trial some 100 1 || result=1
  trial many 1000 1 || result=1
  trial busy 1000 4 || result=1
done
exit "$result"
