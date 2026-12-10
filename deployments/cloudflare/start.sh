#!/bin/sh
set -eu

/app/sms-gateway &
server=$!
HTTP__LISTEN=127.0.0.1:3001 /app/sms-gateway worker &
worker=$!

stop() {
  kill -TERM "$server" "$worker" 2>/dev/null || true
  wait "$server" 2>/dev/null || true
  wait "$worker" 2>/dev/null || true
}

trap 'stop; exit 143' INT TERM
status=0
wait -n "$server" "$worker" || status=$?
stop
exit "$status"
