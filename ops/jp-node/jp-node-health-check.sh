#!/usr/bin/env bash
# JP child node read-only health probe. Run ON the JP host (via the BWH
# jump host: ssh -J bwh root@<jp-host> 'bash -s' < this file), or adapt
# the unit/port names via env. Prints one JSON line; changes nothing.
# No paid monitoring service: this is the checklist probe for manual /
# scheduled read-only checks (see docs/runbooks/jp-node-onboarding.md).
set -u

HY2_SERVICE="${JP_HY2_SERVICE:-hysteria2.service}"
TUIC_SERVICE="${JP_TUIC_SERVICE:-mihomo-tuic.service}"
XRAY_SERVICE="${JP_XRAY_SERVICE:-xray-vless-reality.service}"
SYNC_TIMER="${JP_SYNC_TIMER:-flylink-credential-sync.timer}"
METERING_TIMER="${JP_METERING_TIMER:-flylink-node-metering.timer}"
CERT_PATH="${JP_CERT_PATH:-/etc/letsencrypt/live/jp2.gccwebos.com/fullchain.pem}"
METERING_STATE="${JP_METERING_STATE:-/var/lib/flylink-node-metering/tuic-delta-state.json}"

active() { systemctl is-active "$1" 2>/dev/null || echo "unknown"; }
last_result() {
  systemctl show "$1" -p Result --value 2>/dev/null || echo "unknown"
}
last_trigger_age_sec() {
  local ts now
  ts=$(systemctl show "$1" -p LastTriggerUSec --value 2>/dev/null || echo "")
  if [ -z "$ts" ] || [ "$ts" = "0" ]; then echo -1; return; fi
  now=$(date +%s)
  echo $(( now - ts / 1000000 ))
}
listening() { # proto port -> true/false
  ss -H -l"$1" 2>/dev/null | awk '{print $4}' | grep -q ":$2\$" \
    && echo true || echo false
}
cert_days_left() {
  if [ ! -r "$CERT_PATH" ]; then echo -1; return; fi
  local end end_epoch now
  end=$(openssl x509 -in "$CERT_PATH" -noout -enddate 2>/dev/null \
    | cut -d= -f2-)
  end_epoch=$(date -d "$end" +%s 2>/dev/null || echo 0)
  now=$(date +%s)
  echo $(( (end_epoch - now) / 86400 ))
}
file_age_sec() {
  if [ ! -e "$1" ]; then echo -1; return; fi
  echo $(( $(date +%s) - $(stat -c %Y "$1") ))
}

cat <<JSON
{"host":"$(hostname)","checkedAt":"$(date -u +%FT%TZ)","services":{"hy2":"$(active "$HY2_SERVICE")","tuic":"$(active "$TUIC_SERVICE")","xray":"$(active "$XRAY_SERVICE")"},"listeners":{"vlessTcp8443":$(listening t 8443),"hy2Udp10443":$(listening u 10443),"tuicUdp443":$(listening u 443)},"certDaysLeft":$(cert_days_left),"syncTimer":{"active":"$(active "$SYNC_TIMER")","lastResult":"$(last_result "${SYNC_TIMER%.timer}.service")","lastTriggerAgeSec":$(last_trigger_age_sec "$SYNC_TIMER")},"meteringTimer":{"active":"$(active "$METERING_TIMER")","lastResult":"$(last_result "${METERING_TIMER%.timer}.service")","lastTriggerAgeSec":$(last_trigger_age_sec "$METERING_TIMER")},"meteringStateAgeSec":$(file_age_sec "$METERING_STATE"),"diskFreePct":$(df --output=pcent / 2>/dev/null | tail -1 | tr -dc '0-9')}
JSON
