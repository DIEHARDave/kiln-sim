#!/bin/bash
# The emulated M1D's screen programs, as its sovol_app.service and
# sovol_ui.service run them (again 5 s after they end). m1drun.sh runs this
# in the printer's root.
service() {     # NAME COMMAND
    while :; do
        echo "init: starting $1"
        "$2" || echo "init: $1 ended ($?)"
        sleep 5
    done
}
service sovol_app /opt/sovol_app &
service sovol_ui /usr/local/bin/sovol_ui_wrapper.sh &
wait
