#!/bin/bash
# Dev helper: screenshot a UI route in headless Chromium. Usage: scripts/shot.sh "<url>" out.png [WxH]
URL="$1"; OUT="$2"; SIZE="${3:-1440,900}"
timeout ${SHOT_TIMEOUT:-45} ${BROWSER:-/usr/bin/helium} --headless=new --no-sandbox --disable-gpu --hide-scrollbars \
  --window-size="$SIZE" --virtual-time-budget=${SHOT_BUDGET:-12000} --screenshot="$OUT" "$URL" >/dev/null 2>&1
