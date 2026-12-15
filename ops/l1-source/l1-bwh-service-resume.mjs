const noJob = value => ['', '0', '0 /'].includes(value);
export function planAppRecovery({guardMode,before,observed}){
  if(guardMode!=='armed'||!noJob(observed?.Job)||before?.active!==true)return 'observe';
  const pid=Number(observed.MainPID);
  if(observed.ActiveState==='active'&&observed.SubState==='running'&&pid===before.pid&&observed.InvocationID===before.invocation)
    return 'restart';
  if(pid===0&&['inactive','failed'].includes(observed.ActiveState)&&['dead','failed'].includes(observed.SubState))
    return 'start';
  return 'observe';
}

export function planWatchdogLaunch({first,nonDispatch,retried,policySha,freezeDigest}){
  if(!first&&!nonDispatch&&!retried)return 'first';
  if(!first||!nonDispatch||retried)return 'stop';
  const match=r=>r.policySha===policySha&&r.freezeDigest===freezeDigest;
  return match(first)&&match(nonDispatch)&&nonDispatch.kind==='systemctl_not_spawned'?'retry':'stop';
}

// A timeout, a nonzero exit from a launched systemctl, and disconnects do
// not prove that the systemd request was never queued.
export function systemctlWasNotSpawned(e,path){
  return e?.path===path&&e.syscall==='spawn '+path&&['ENOENT','EACCES','ENOTDIR'].includes(e.code)&&
    e.killed!==true&&!e.signal;
}
