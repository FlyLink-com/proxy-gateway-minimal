set -euo pipefail
d=$1
[[ "$d" =~ ^/var/tmp/flylink-l1-restart-fixture\.[a-zA-Z0-9]+$ && -O "$d" ]]
cd "$d"
u=flylink-l1-restart-fixture-${d##*.}.service
n=/usr/local/bin/node
wait_pid(){
  local previous=$1 p
  for i in {1..60}; do
    p=$(systemctl show "$u" -P MainPID)
    if [[ "$p" != 0 && "$p" != "$previous" && -S "$d/health-$p.sock" ]]; then printf '%s\n' "$p"; return; fi
    sleep .2
  done
  return 1
}
healthy(){ [[ $(curl -sS --max-time 3 --unix-socket "$d/health-$1.sock" http://localhost/ 2>/dev/null || true) == healthy ]] ; }
cleanup(){ sudo -n systemctl stop "$u" >/dev/null 2>&1 || true; if [[ "$u" =~ ^flylink-l1-restart-fixture-[a-zA-Z0-9]+\.service$ ]]; then sudo -n rm -f -- "/run/systemd/system/$u"; sudo -n systemctl daemon-reload; fi; }
trap cleanup EXIT
"$n" "$d/restart-fixture.mjs" init "$d"
cat > "$d/$u" <<EOF
[Unit]
Description=Disposable FlyLink restart fence test
[Service]
User=admin
Type=exec
Restart=always
RestartSec=3s
RuntimeMaxSec=45s
NoNewPrivileges=yes
PrivateNetwork=yes
ExecCondition=$n $d/restart-fixture.mjs gate $d
ExecStart=$n $d/restart-fixture.mjs worker $d
EOF
sudo -n install -m 0644 "$d/$u" "/run/systemd/system/$u"
sudo -n systemctl daemon-reload
sudo -n systemctl start "$u"
p1=$(wait_pid 0)
[[ $(systemctl show "$u" -P Restart) == always && $(systemctl show "$u" -P RestartUSec) == 3s ]]
kill -KILL "$p1"
p2=$(wait_pid "$p1")
"$n" "$d/restart-fixture.mjs" freeze "$d"
kill -KILL "$p2"
sleep 7
[[ $(systemctl show "$u" -P MainPID) == 0 ]]
[[ $(grep -c '"event":"APP_READY"' "$d/events.jsonl") == 2 ]]
[[ $(grep -c '"event":"HOLD_UNVERIFIED"' "$d/events.jsonl") == 1 ]]
"$n" "$d/restart-fixture.mjs" thaw "$d"
sudo -n systemctl start "$u"
p3=$(wait_pid "$p2")
[[ "$p3" != "$p1" ]]
[[ $(grep -c '"event":"APP_READY"' "$d/events.jsonl") == 3 ]]
python3 - "$d" <<'PY'
import sys,socket,json,pathlib
d=pathlib.Path(sys.argv[1]); events=list(map(json.loads,(d/'events.jsonl').read_text().splitlines()))
a=[r for r in events if r['event']=='APP_READY']
assert len({r['invocation'] for r in a})==3 and all(r['invocation'] for r in a)
names=[r['event'] for r in events]
assert names==['ALLOW_NORMAL','APP_READY','ALLOW_NORMAL','APP_READY','T1-durable','HOLD_UNVERIFIED','T5-durable','ALLOW_EXACT_T5','APP_READY'],names
s=socket.socket(socket.AF_UNIX);s.settimeout(3);s.connect(str(d/('health-%d.sock'%a[-1]['pid'])));assert s.recv(64)==b'healthy';s.close()
print(json.dumps({'status':'PASS','scope':'isolated-systemd-synthetic-sqlite','restart':'always','restartDelaySeconds':3,'frozenWaitSeconds':7,'normalRestarts':1,'prematureStarts':0,'postThawStarts':1,'healthy':True,'events':events}))
PY
