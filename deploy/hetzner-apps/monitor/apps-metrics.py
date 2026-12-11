#!/usr/bin/env python3
"""Load metrics for the Hetzner apps server (afrisoft-apps-1). Installed at
/opt/apps/monitor/apps-metrics.py.

  apps-metrics.py sample   every 5 min (systemd timer apps-metrics.timer): appends one
                           line to /var/lib/apps-metrics/samples.jsonl (8 days kept)
  apps-metrics.py report   prints a JSON summary (now + last 24 h). This is the forced
                           command of the read-only GitHub key: it reads, never changes.

Thresholds live in .github/workflows/monitor-hetzner-load.yml, not here.
"""
import json
import os
import subprocess
import sys
import time

DIR = '/var/lib/apps-metrics'
SAMPLES = os.path.join(DIR, 'samples.jsonl')
EXPECTED = '/opt/apps/monitor/expected-containers.txt'
BACKUP_DIR = '/var/backups/apps'
PG = 'infra-postgres-1'
KEEP_S = 8 * 86400


def sh(cmd, timeout=30):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ''


def cpu_busy_pct(window=3.0):
    def read():
        with open('/proc/stat') as f:
            v = [int(x) for x in f.readline().split()[1:]]
        idle = v[3] + v[4]
        return sum(v), idle
    t1, i1 = read()
    time.sleep(window)
    t2, i2 = read()
    dt = t2 - t1
    return round(100.0 * (1 - (i2 - i1) / dt), 1) if dt > 0 else 0.0


def meminfo():
    m = {}
    with open('/proc/meminfo') as f:
        for line in f:
            k, v = line.split(':', 1)
            m[k] = int(v.split()[0])  # kB
    return m


def disk_pct(path='/'):
    s = os.statvfs(path)
    total = s.f_blocks * s.f_frsize
    free = s.f_bavail * s.f_frsize
    return round(100.0 * (total - free) / total, 1) if total else 0.0


def pg_connections():
    out = sh(['docker', 'exec', PG, 'psql', '-U', 'postgres', '-tAc',
              "select count(*), current_setting('max_connections') from pg_stat_activity"])
    try:
        used, mx = out.strip().split('|')
        return int(used), int(mx)
    except ValueError:
        return None, None


def container_mem():
    """name -> % of its own memory limit."""
    out = sh(['docker', 'stats', '--no-stream', '--format', '{{.Name}}|{{.MemPerc}}'], timeout=60)
    res = {}
    for line in out.splitlines():
        try:
            name, pct = line.split('|')
            res[name] = float(pct.strip().rstrip('%'))
        except ValueError:
            pass
    return res


def sample():
    os.makedirs(DIR, exist_ok=True)
    m = meminfo()
    used, mx = pg_connections()
    row = {
        't': int(time.time()),
        'cpu': cpu_busy_pct(),
        'load5': float(open('/proc/loadavg').read().split()[1]),
        'mem_avail_pct': round(100.0 * m['MemAvailable'] / m['MemTotal'], 1),
        'swap_used_mb': round((m.get('SwapTotal', 0) - m.get('SwapFree', 0)) / 1024),
        'disk_pct': disk_pct(),
        'pg': used,
        'pg_max': mx,
        'ctr_mem': container_mem(),
    }
    cutoff = row['t'] - KEEP_S
    kept = []
    if os.path.exists(SAMPLES):
        with open(SAMPLES) as f:
            for line in f:
                try:
                    if json.loads(line)['t'] >= cutoff:
                        kept.append(line.rstrip('\n'))
                except (ValueError, KeyError):
                    pass
    kept.append(json.dumps(row, separators=(',', ':')))
    tmp = SAMPLES + '.tmp'
    with open(tmp, 'w') as f:
        f.write('\n'.join(kept) + '\n')
    os.replace(tmp, SAMPLES)


def containers():
    out = sh(['docker', 'ps', '-a', '--format', '{{.Names}}|{{.State}}'])
    state = dict(l.split('|', 1) for l in out.splitlines() if '|' in l)
    expected = []
    if os.path.exists(EXPECTED):
        expected = [l.strip() for l in open(EXPECTED) if l.strip() and not l.startswith('#')]
    down = [n for n in expected if state.get(n) != 'running']
    oom = []
    for n in state:
        if sh(['docker', 'inspect', '-f', '{{.State.OOMKilled}}', n]).strip() == 'true':
            oom.append(n)
    return {'expected': len(expected), 'running': sum(1 for s in state.values() if s == 'running'),
            'down': down, 'oom_killed': oom}


def age_h(path):
    try:
        return round((time.time() - os.path.getmtime(path)) / 3600, 1)
    except OSError:
        return None


def report():
    now = time.time()
    rows = []
    if os.path.exists(SAMPLES):
        with open(SAMPLES) as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get('t', 0) >= now - 86400:
                    rows.append(r)
    nproc = os.cpu_count() or 1
    last = rows[-1] if rows else {}
    ctr_max = {}
    for r in rows:
        for n, p in (r.get('ctr_mem') or {}).items():
            ctr_max[n] = max(ctr_max.get(n, 0), p)
    pgs = [r['pg'] for r in rows if r.get('pg') is not None]
    out = {
        'host': os.uname().nodename,
        'nproc': nproc,
        'samples_24h': len(rows),
        'last_sample_age_min': round((now - last['t']) / 60) if last else None,
        'now': {k: last.get(k) for k in ('cpu', 'load5', 'mem_avail_pct', 'swap_used_mb', 'disk_pct', 'pg', 'pg_max')},
        'day': {
            'cpu_max': max((r['cpu'] for r in rows), default=None),
            'cpu_avg': round(sum(r['cpu'] for r in rows) / len(rows), 1) if rows else None,
            # 5-min samples where the run queue exceeded the cores → minutes of saturation
            'cpu_saturated_min': 5 * sum(1 for r in rows if r.get('load5', 0) > nproc),
            'mem_avail_min_pct': min((r['mem_avail_pct'] for r in rows), default=None),
            'swap_max_mb': max((r.get('swap_used_mb', 0) for r in rows), default=None),
            'pg_max_used': max(pgs, default=None),
            'container_mem_max_pct': dict(sorted(ctr_max.items(), key=lambda kv: -kv[1])),
        },
        'containers': containers(),
        'backup': {
            'local_age_h': age_h(os.path.join(BACKUP_DIR, 'latest')),
            'offsite_age_h': age_h(os.path.join(BACKUP_DIR, '.offsite-ok')),
        },
    }
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    # The GitHub key's forced command passes "report" itself: whatever the client
    # asks for, it can only read.
    if sys.argv[1:] == ['sample']:
        sample()
    else:
        report()
