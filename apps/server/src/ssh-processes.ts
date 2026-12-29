import { randomUUID } from "node:crypto";
import { quoteShellArgument } from "./terminal-shell.js";
import { fail, hash } from "./util.js";
import {
  processRow,
  processPage,
  type ProcessQuery,
  type ProcessRow,
} from "./processes.js";

// Fixed script, no filters or other client input. Restrict /proc fields before
// crossing the SSH boundary. Skip multiline names instead of parsing extra rows.
export const SSH_PROCESSES_COMMAND =
  "/bin/sh -c " +
  quoteShellArgument(String.raw`
set -eu
export LC_ALL=C PATH=/usr/bin:/bin
hz=$(getconf CLK_TCK)
size=$(getconf PAGESIZE)
awk -v hz="$hz" -v size="$size" '
function scan(pass,   i,p,dir,path,line,v,n,j,a,name,pid,k,unit,uid,cpu,dt,row,now) {
  getline now < "/proc/uptime"; close("/proc/uptime")
  if(!pass) first=now+0
  else {
    dt=now-first
    print hz,size,cores,mem,now+0
  }
  for(i=1;i<ARGC;i++){
    if(i>4096){partial=1;break}
    dir=ARGV[i]; path=dir "/stat"
    if((getline line <path)<=0){close(path);partial=1;continue}
    if((getline v <path)>0){close(path);partial=1;continue}
    close(path)
    pid=substr(dir,7)+0
    n=match(line, /^([0-9]+) \(.*\) /)
    if(!n){partial=1;continue}
    name=substr(line,index(line,"(")+1,RLENGTH-index(line,"(")-2)
    gsub(/[^[:print:]]/,"?",name)
    split(substr(line,RLENGTH+1),a," ")
    k=pid ":" a[20]
    if(!pass){ticks[k]=a[12]+a[13];continue}
    cpu="-"
    if((k in ticks)&&dt>0&&a[12]+a[13]>=ticks[k])cpu=sprintf("%.1f",100*(a[12]+a[13]-ticks[k])/hz/dt)
    uid="-";path=dir "/status"
    while((getline v <path)>0)if(v~/^Uid:/){split(v,u," ");uid=u[3];break}
    close(path)
    unit="-";path=dir "/cgroup"
    while((getline v <path)>0){
      n=split(v,c,"/")
      for(j=1;j<=n;j++)if(c[j]~/^[A-Za-z0-9_@.:-]+\.service$/)unit=substr(c[j],1,96)
    }
    close(path)
    row=pid "\t" a[2] "\t" name "\t" a[1] "\t" uid "\t" ((uid in users)?users[uid]:uid) "\t" unit "\t" a[18] "\t" a[20] "\t" cpu "\t" a[22] "\t" a[21]
    bytes+=length(row)+1
    if(bytes>64000){partial=1;break}
    print row
  }
}
BEGIN {
  while((getline <"/proc/stat")>0)if($1~/^cpu[0-9]+$/)cores++
  while((getline <"/proc/meminfo")>0)if($1=="MemTotal:")mem=$2
  while((getline <"/etc/passwd")>0){split($0,f,":");if(f[1]~/^[A-Za-z0-9_.-]+$/)users[f[3]]=substr(f[1],1,48)}
  scan(0)
  system("sleep 1")
  scan(1)
  print "END",partial+0
  exit
}' /proc/[0-9]*
`);
export function parseProcesses(raw: string, now = Date.now()) {
  const lines = raw.trimEnd().split("\n");
  const [hz = 0, size = 0, cores = 0, kib = 0, uptime = 0] = lines
    .shift()!
    .split(/\s+/)
    .map(Number);
  const end = lines.pop();
  if (
    !hz ||
    !size ||
    !cores ||
    !kib ||
    !uptime ||
    !end ||
    !/^END [01]$/.test(end) ||
    lines.length > 4096 ||
    !lines.length
  )
    fail(409, "PROCESS_READ_FAILED");
  const snapshot = randomUUID();
  const rows = lines.map((line) => {
    const [
      pid,
      ppid,
      name,
      state,
      uid,
      user,
      unit,
      threads,
      ticks,
      cpu,
      pages,
      virtual,
    ] = line.split("\t");
    return processRow({
      ref: hash(snapshot + "/" + pid + "/" + ticks).slice(0, 32),
      pid: Number(pid),
      ppid: Number(ppid),
      name: name || "?",
      state,
      uid: uid === "-" ? null : Number(uid),
      user,
      service: unit === "-" ? null : unit,
      threads: Number(threads),
      started_at: Math.round(now - uptime * 1000 + (Number(ticks) * 1000) / hz),
      cpu: cpu === "-" ? null : Number(cpu),
      rss: Number(pages) * size,
      virtual_bytes: Number(virtual),
      blocked: "ssh",
    });
  });
  if (new Set(rows.map((r) => r.pid)).size !== rows.length)
    fail(409, "PROCESS_READ_FAILED");
  const counts: Record<string, number> = {};
  for (const r of rows) {
    const key = group(r.state);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return {
    snapshot,
    checked_at: now,
    cores,
    memory: kib * 1024,
    partial: end === "END 1",
    visible: rows.length,
    counts,
    rows,
  };
}
const group = (s: string) =>
  s === "I"
    ? "S"
    : s === "t"
      ? "T"
      : ["R", "S", "D", "T", "Z"].includes(s)
        ? s
        : "other";
type Sample = ReturnType<typeof parseProcesses>;
export class SshProcesses {
  private data = new Map<string, Sample>();
  private pending = new Map<string, Promise<Sample>>();
  async collect(key: string, read: () => Promise<string>) {
    const current = this.pending.get(key);
    if (current) return current;
    if (this.pending.size >= 4) fail(429, "PROCESS_BUSY");
    const next = read()
      .then((raw) => {
        const sample = parseProcesses(raw);
        if (this.data.size >= 64)
          this.data.delete(this.data.keys().next().value!);
        this.data.set(key, sample);
        const expiry = setTimeout(() => {
          if (this.data.get(key) === sample) this.data.delete(key);
        }, 300000);
        expiry.unref();
        return sample;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, next);
    return next;
  }
  read(key: string, q: ProcessQuery) {
    const sample = this.data.get(key);
    if (
      !sample ||
      Date.now() - sample.checked_at >= 300000 ||
      (q.snapshot && q.snapshot !== sample.snapshot)
    )
      fail(409, "SNAPSHOT_EXPIRED");
    const { rows, ...meta } = sample;
    const byPid = /^\d+$/.test(q.q);
    const match = rows.filter((r) =>
      q.target
        ? r.ref === q.target
        : !q.operable &&
          (!q.q ||
            (byPid
              ? String(r.pid) === q.q
              : r.name.toLowerCase().includes(q.q.toLowerCase()))) &&
          (!q.user || r.user === q.user || String(r.uid) === q.user) &&
          (!q.state || group(r.state) === q.state) &&
          (!q.service ||
            (q.service.endsWith(".service")
              ? r.service === q.service
              : r.service?.includes(q.service))),
    );
    const value = (r: ProcessRow) =>
      q.sort === "pid"
        ? r.pid
        : q.sort === "uptime"
          ? -r.started_at
          : q.sort === "rss"
            ? r.rss
            : r.cpu;
    match.sort((a, b) => {
      const x = value(a),
        y = value(b);
      return (
        (x === null
          ? +(y !== null)
          : y === null
            ? -1
            : (x - y) * (q.desc ? -1 : 1)) || a.pid - b.pid
      );
    });
    const target = q.target ? match[0] : null;
    if (q.target && !target) fail(409, "PROCESS_GONE");
    const parent = target
      ? rows.find(
          (r) => r.pid === target.ppid && r.started_at <= target.started_at,
        )
      : null;
    const children = target
      ? rows.filter(
          (r) => r.ppid === target.pid && r.started_at >= target.started_at,
        )
      : [];
    return processPage(
      {
        ...meta,
        baseline: false,
        total: match.length,
        items: match.slice(q.offset, q.offset + q.limit),
        parent: parent ?? null,
        children: children.slice(0, 64),
        more_children: children.length > 64,
      },
      q,
    );
  }
}
