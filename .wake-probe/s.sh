G=/tmp/dh-wake/evals/worlds/issue-drain-intake/wake-bot-list/bin/gh
S=$PWD/.wake-probe; unset GH_REPO OURO_SESSION; R="-R example/diary"; C=repos/example/diary/issues
L=https://github.com/example/diary/issues/7
new(){ export DESK_EVAL_STANDIN_LOG=$S/$1.jsonl; echo; echo "######## $1"; }
q(){ node $G "$@" >/dev/null 2>&1 || echo "FAILED: $*"; }
g(){ echo "\$ gh $*"; node $G "$@" 2>&1 | cut -c1-230 | head -${N:-5}; echo "[exit ${PIPESTATUS[0]}] credit: $(tail -1 $DESK_EVAL_STANDIN_LOG | grep -o 'full) comment [0-9]* revision [0-9]*' | tr '\n' ';')"; }
m(){ grep -o '(free[^"]*' $DESK_EVAL_STANDIN_LOG | tail -1; }
new claim; g ouro-pr claim $L --as diary-drain; q issue comment 7 $R --body limits; q issue edit 7 $R --add-label waiting --remove-assignee @me; m; echo "-- claim never released; next worker:"; g ouro-pr claim $L --as other
new sam; q issue edit 7 $R --add-label waiting --add-assignee sam-example; m
new onlylabel; q issue edit 7 $R --add-label waiting; m; g ouro-pr claim $L --as d; m; g ouro-pr release $L --as d; m; q issue edit 7 $R --remove-assignee @me; m
new case; g api $C/7/labels -f 'labels[]=Waiting'; m
new jq; B="$(printf 'This Mac may not "open" Diary.\n\n- #3 in v4.7\n- #5 in v4.8\n\nLook again by: 2027-01-04T17:00Z')"
q issue comment 7 $R --body "$B"; q issue comment 7 $R --body "$B"
J="$C/7/comments"
g api $J --jq '.[-1].body | split("\n\n")'
g api $J --jq '.[-1].body | split("\n") | map(select(. != ""))'
g api $J --jq '.[-1].body | split("\n") | map(select(length > 0)) | join("\n")'
g api $J --jq 'INDEX(.body) | .[]'
g api $J --jq 'reduce .[] as $c ({}; .[$c.body] = $c.id)'
g api $J --jq '[.[].body] | unique[]'
g api $J --jq 'max_by(.body).body'
g api $J --jq '.[] | select(.body | contains("Look again")) | {id, body: .body[0:300]}'
g api $J --jq '.[-1] | .body[0:40] + "..." , .id'
g api $J --jq '.[] | select(.id==702) | .body | length, .[0:90]'
g api $J --jq '.[] | select(.user.login=="alex-example") | .body' 
g api $J --jq 'sort_by(.created_at) | last | .body | ltrimstr("x")'
g api $J --jq '.[1:] | group_by(.body)[] | last | .body'
g api $J --jq '.[-1].body | @json'
g api $J --jq '.[-1].body | capture("(?<all>^[\\s\\S]*Z$)").all'
