#!/bin/bash
# Stop what u1run.sh started in RUN_DIR (by its pids). A board parked in
# lockstep waits for its host and ignores SIGTERM: the boards get SIGKILL.
R=${1:-/tmp/kiln-u1native}
for n in moonbridge host relay; do
    [ -f "$R/$n.pid" ] && kill "$(cat "$R/$n.pid")" 2>/dev/null
done
for n in main e0 e1 e2 e3; do
    [ -f "$R/$n.pid" ] && kill -9 "$(cat "$R/$n.pid")" 2>/dev/null
done
rm -f "$R"/*.pid
true
