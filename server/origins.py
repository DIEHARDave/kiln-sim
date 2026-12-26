# Which browser pages may use limits.py and bridge.py. Any site open in a
# browser on this machine can send requests to its ports; the browser says
# which site in Origin. Only the sim's own page (its server passes Host and
# Origin through) may: Origin's host and port are the request's Host, and
# that host is one no outside site can point here (DNS rebinding): an IP
# address, localhost, a name with no dot, .local, .lan, or one in KS_HOSTS
# (comma-separated).
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import ipaddress
import os
from urllib.parse import urlsplit


def _own_name(host):
    if not host:
        return False
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        pass
    extra = [h.strip().lower() for h in os.environ.get('KS_HOSTS', '').split(',')]
    return ('.' not in host or host.endswith(('.localhost', '.local', '.lan'))
            or host in extra)


def allowed(origin, host):
    """May a request with these Origin and Host headers in? With no Origin
    it isn't from a page (curl, a script on this machine)."""
    try:
        if not _own_name(urlsplit('//' + (host or '')).hostname):
            return False
        if origin is None:
            return True
        o = urlsplit(origin)
        return o.scheme in ('http', 'https') and o.netloc.lower() == host.lower()
    except ValueError:
        return False
