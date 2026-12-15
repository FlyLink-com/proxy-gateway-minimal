set -euo pipefail
d=$1
[[ "$d" =~ ^/var/tmp/flylink-cli-app-isolated\.[a-zA-Z0-9]+$ && -O "$d" ]]
ref=/var/tmp/flylink-cli-app-isolated.LeQw4GuK/source
test -f "$ref/ops/d1-isolated-app-boot.fixture.mjs"
test -d "$ref/node_modules/better-sqlite3"
test ! -e "$ref/.env"
mkdir "$d/source"
cp -a "$ref/ops" "$ref/server" "$ref/scripts" "$ref/shared" "$ref/node_modules" "$ref/package.json" "$d/source/"
cp "$d/l1-bwh-restart-condition.mjs" "$d/l1-restart-fence.mjs" "$d/l1-bwh-t5-bound-adapter.mjs" "$d/actual-restart.mjs" "$d/source/ops/"
n=/usr/local/bin/node
u=flylink-l1-restart-app-${d##*.}.service
f="$d/source/ops/actual-restart.mjs"
app="$d/source/ops/d1-isolated-app-boot.fixture.mjs"
test ! -e "/run/systemd/system/$u"
cleanup(){ sudo -n systemctl stop "$u" >/dev/null 2>&1 || true; sudo -n rm -f -- "/run/systemd/system/$u"; sudo -n systemctl daemon-reload; }
trap cleanup EXIT
"$n" "$app" init >"$d/init.log" 2>&1 || { tail -20 "$d/init.log"; exit 2; }
"$n" "$f" idle "$d"
cat > "$d/$u" <<EOF
[Unit]
Description=FlyLink disposable real-app restart proof
[Service]
User=admin
Type=exec
WorkingDirectory=$d/source
Restart=always
RestartSec=3s
RuntimeMaxSec=70s
PrivateNetwork=yes
NoNewPrivileges=yes
ExecCondition=$n $f gate $d
ExecStart=$n $app serve
EOF
sudo -n install -m 0644 "$d/$u" "/run/systemd/system/$u"
sudo -n systemctl daemon-reload
sudo -n systemctl start "$u"
wait_new(){
 local old=$1 p i
 for i in {1..80}; do
  p=$(systemctl show "$u" -P MainPID)
  if [[ "$p" != "$old" && "$p" != 0 ]] && journalctl -u "$u" "_PID=$p" --no-pager -o cat | grep -Fq isolated-flylink-commerce-timer-ready; then printf '%s\n' "$p"; return; fi
  sleep .25
 done
 journalctl -u "$u" --no-pager -n 14 >&2 || true; return 1
}
p1=$(wait_new 0)
inv1=$(systemctl show "$u" -P InvocationID)
"$n" "$f" t1-fixture "$d"
kill -KILL "$p1"
sleep 7
[[ $(systemctl show "$u" -P MainPID) == 0 ]]
[[ $(grep -c HOLD_UNVERIFIED "$d/restart-events.jsonl") == 1 ]]
"$n" "$f" t5 "$d"
sudo -n systemctl start "$u"
p2=$(wait_new "$p1")
inv2=$(systemctl show "$u" -P InvocationID)
[[ -n "$inv1" && -n "$inv2" && "$inv1" != "$inv2" ]]
health=$(sudo -n nsenter -t "$p2" -n curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:23456/api/health)
[[ "$health" == 200 ]]
[[ $(grep -c ALLOW_EXACT_T5 "$d/restart-events.jsonl") == 1 ]]
echo 'PASS: actual app; 3s auto-restart held for 7s; real recovery T5; one new application instance; HTTP 200; scheduler timer armed'
cat "$d/restart-events.jsonl"
cleanup
trap - EXIT
test ! -e "/run/systemd/system/$u"
[[ $(systemctl show "$u" -P LoadState) == not-found ]]
echo cleanup_verified
