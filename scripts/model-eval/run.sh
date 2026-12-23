#!/usr/bin/env bash
# Replays scheduled tasks on two models, each run in its own sandboxed copy of the live
# project and vault. Runs on the box; judge results on the Mac with judge.mjs.
# Usage: run.sh <workspace> <rounds> <model-a> <model-b> <task-id>...
# Rerunning with the same workspace reuses its snapshot and skips completed runs.
set -euo pipefail
WS=$1 ROUNDS=$2 MA=$3 MB=$4
shift 4
LIVE=$HOME/dev/nanoclaw
HERE=$(cd "$(dirname "$0")" && pwd)
export PATH=$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" | tail -1)/bin:$PATH
export LIVE
umask 077
mkdir -p "$WS" && WS=$(cd "$WS" && pwd) # absolute: replays run from inside their own copy
SNAP=$WS/snapshot
# Settings the sandbox keeps from .env. No secrets: replays reach models through the gateway,
# and the project mount would otherwise expose the Telegram and Home Assistant tokens to the agent.
SAFE_ENV='^(CHANNELS|SOUL_ENABLED|CONTAINER_DNS_SERVERS|MODEL_ROUTING_CONFIG)='

dump_db() { # one line per row, for diffing what a run changed in the DB
  node -e '
    const db = new (require(process.env.LIVE + "/node_modules/better-sqlite3"))(process.argv[1], { readonly: true });
    for (const { name } of db.prepare("select name from sqlite_master where type=\x27table\x27 and name not like \x27sqlite_%\x27 order by name").all())
      for (const row of db.prepare(`select * from "${name}"`).iterate()) console.log(name + "\t" + JSON.stringify(row));
  ' "$1"
}

route_for() { # the task's live route with only the model swapped; unrouted tasks get role "eval"
  node -e '
    const c = require(process.env.HOME + "/.config/nanoclaw/model-routing.json");
    const [task, model] = process.argv.slice(1);
    const role = c.tasks[task], r = role && c.roles[role];
    const route = { role: role || "eval", model, baseUrl: c.baseUrl };
    if (r && r.classificationModel) route.classificationModel = r.classificationModel;
    console.log(JSON.stringify(route));
  ' "$1" "$2"
}

diff_into() { # <out> <before-prefix> <after-prefix> <diff args...>; paths rewritten so they don't reveal the model
  local out=$1 before=$2 after=$3 rc=0
  shift 3
  diff "$@" > "$out.raw" || rc=$?
  (( rc <= 1 )) || { echo "diff failed ($rc): $*" >&2; return 1; } # 1 only means the inputs differ
  sed "s#$before#before/#g; s#$after#after/#g" "$out.raw" > "$out" && rm "$out.raw"
}

collect() { # what the run changed; any failure leaves the run in place for inspection
  local RUN=$1
  diff_into "$RUN/out/groups.diff" "$SNAP/project/" "$RUN/project/" \
    -ruN --exclude=logs --exclude=node_modules "$SNAP/project/groups" "$RUN/project/groups" || return 1
  diff_into "$RUN/out/vault.diff" "$SNAP/home/" "$RUN/home/" -ruN "$SNAP/home/vaults" "$RUN/home/vaults" || return 1
  # Messages, bets and task changes the run queued for the host; nothing delivers them in a replay.
  # current_tasks.json is rewritten by replay.mjs itself, not the agent.
  diff_into "$RUN/out/ipc.diff" "$SNAP/project/" "$RUN/project/" \
    -ruN --exclude=current_tasks.json "$SNAP/project/data/ipc" "$RUN/project/data/ipc" || return 1
  dump_db "$RUN/project/store/messages.db" > "$RUN/db.txt" || return 1
  diff_into "$RUN/out/db.diff" "$SNAP/db.txt" "$RUN/db.txt" -u "$SNAP/db.txt" "$RUN/db.txt" || return 1
}

if [ ! -f "$SNAP/done" ]; then
  rm -rf "$SNAP" && mkdir -p "$SNAP"
  rsync -a --exclude /node_modules --exclude /.git --exclude '/dist.old.*' --exclude /logs \
    --exclude /runs --exclude '/store/messages.db*' --exclude /.env "$LIVE/" "$SNAP/project/"
  grep -E "$SAFE_ENV" "$LIVE/.env" > "$SNAP/project/.env" || true
  mkdir -p "$SNAP/project/store" "$SNAP/home/.config/nanoclaw" "$SNAP/home/vaults"
  node -e '
    const db = new (require(process.env.LIVE + "/node_modules/better-sqlite3"))(process.env.LIVE + "/store/messages.db", { readonly: true });
    db.backup(process.argv[1]).then(() => process.exit(0));
  ' "$SNAP/project/store/messages.db"
  cp "$HOME/.config/nanoclaw/mount-allowlist.json" "$SNAP/home/.config/nanoclaw/"
  rsync -a "$HOME/vaults/notes" "$SNAP/home/vaults/"
  # Refuse symlinks into live files: host-side setup before each run would write through them.
  while IFS= read -r l; do
    t=$(realpath -m "$l")
    case "$t" in "$SNAP"/*) ;; *) [ ! -e "$t" ] || { echo "snapshot symlink escapes: $l -> $t" >&2; exit 1; } ;; esac
  done < <(find "$SNAP" -type l -not -path '*/node_modules/*')
  dump_db "$SNAP/project/store/messages.db" > "$SNAP/db.txt"
  date -Is > "$SNAP/done"
fi

for r in $(seq 1 "$ROUNDS"); do
  for t in "$@"; do
    # Alternate which model goes first, so neither always sees the fresher web.
    if (( r % 2 )); then order=("$MA" "$MB"); else order=("$MB" "$MA"); fi
    for m in "${order[@]}"; do
      RUN=$WS/runs/r$r/$t/$m
      [ -f "$RUN/out/complete" ] && continue
      rm -rf "$RUN" && mkdir -p "$RUN/out"
      cp -a "$SNAP/project" "$SNAP/home" "$RUN/"
      grep -E "$SAFE_ENV" "$SNAP/project/.env" > "$RUN/project/.env" || true # even if the snapshot predates this
      ln -s "$LIVE/node_modules" "$RUN/project/node_modules"
      echo "$(date -Is) start r$r $t $m"
      (cd "$RUN/project" && HOME=$RUN/home node "$HERE/replay.mjs" "$t" "$(route_for "$t" "$m")" "$RUN/out") \
        > "$RUN/out/replay.log" 2>&1 || echo "$(date -Is) replay failed: r$r $t $m"
      if [ -f "$RUN/out/run.json" ] && collect "$RUN"; then
        touch "$RUN/out/complete"
        rm -rf "$RUN/project" "$RUN/home" "$RUN/db.txt"
        echo "$(date -Is) done  r$r $t $m"
      else
        echo "$(date -Is) INCOMPLETE r$r $t $m: kept $RUN for inspection"
      fi
    done
  done
done
echo "$(date -Is) all runs finished"
