#!/usr/bin/env python3
"""Idle guard for the agent workstation. Runs as root once a minute from a systemd timer.

Every probe says busy, idle or unknown, and unknown counts as busy. The host stops only after
every probe has read idle on every tick for the whole idle window, and again after draining.
The owner's setting is the IdleStop tag on the instance, which agents cannot change:
  a number   "live": stop after that many idle minutes
  off        "on-request": stop only when StopRequested asks for it, and still only once idle
  not set    the mode in the config file; "log-only" does everything except drain and power off
"""
import datetime as dt
import fcntl
import json
import os
import pwd
import re
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from collections import namedtuple

CONFIG = "/etc/agent-guard.json"
RUN_DIR = "/run/agent-guard"
LEASE_DIR = "/run/agent-leases"
DRAINING = RUN_DIR + "/draining"
UPDATE_LOCK = RUN_DIR + "/update.lock"  # held by workstation_update.py while it installs
BUSY, IDLE, UNKNOWN = "busy", "idle", "unknown"

DEFAULTS = {
    "mode": "log-only",  # or "live"; only used while there is no IdleStop tag
    "idle_minutes": 45,
    "max_tick_gap_seconds": 180,  # a longer gap means we were not watching, so start over
    "stop_request_valid_minutes": 60,
    "keep_warm_max_hours": 4,
    "agent_user": "agent",
    # Units of the agent user that run all the time and do not mean work is happening.
    "quiet_units": ["init.scope", "dbus.service", "docker.service", "gpg-agent.service",
                    "at-spi-dbus-bus.service"],  # the last one is a helper browsers start and leave behind
    "docker": False,  # turn on once rootless Docker is installed
    "t3": False,  # turn on once T3 is installed
    "t3_db": "/home/agent/.t3/userdata/statev2.sqlite",
    "t3_url": "http://127.0.0.1:3773/.well-known/t3/environment",
    "t3_helper_seconds": 60,  # T3's own update and status checks are shorter than this
    "schedule_lead_minutes": 15,  # a T3 scheduled task due this soon keeps the host up
    # Leave off: Tailscale remembers that it was closed, so T3 would be unreachable after the next
    # start. Turning this on needs something that opens it again at boot.
    "tailscale_serve": False,
}


# --- decision (pure, unit tested) -------------------------------------------------------------

def parse_utc(text):
    return dt.datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ").replace(
        tzinfo=dt.timezone.utc).timestamp()


def keep_warm(tag, now, max_hours):
    if tag is None:
        return IDLE, "not set"
    try:
        until = parse_utc(tag)
    except ValueError:
        return UNKNOWN, "unreadable KeepWarmUntil %r" % tag
    if until <= now:
        return IDLE, "expired"
    if until > now + max_hours * 3600 + 300:
        return UNKNOWN, "KeepWarmUntil %s is beyond the %sh limit" % (tag, max_hours)
    return BUSY, "until %s" % tag


def stop_requested(tag, now, booted_at, valid_minutes):
    """A request counts only if made since this boot, so an old tag cannot stop a fresh start."""
    if tag is None:
        return False
    try:
        at = parse_utc(tag)
    except ValueError:
        return False
    return at > booted_at and now - at <= valid_minutes * 60


def idle_setting(tag, cfg):
    """(mode, minutes) from the IdleStop tag. One we cannot read never stops the host by itself."""
    if tag is None:
        return cfg["mode"], cfg["idle_minutes"]
    if tag.isascii() and tag.isdigit() and 15 <= int(tag) <= 240:
        return "live", int(tag)
    return "on-request" if tag == "off" else "log-only", cfg["idle_minutes"]


def should_stop(verdict, mode, requested):
    return verdict == "STOP" and (mode == "live" or (mode == "on-request" and requested))


def decide(probes, state, uptime, requested, cfg):
    """Returns (verdict, holding, new_state). `uptime` is monotonic, so clock changes are harmless."""
    holding = {k: v for k, v in probes.items() if v[0] != IDLE}
    if holding or not probes:
        return "BUSY", holding, {"last_tick": uptime, "idle_since": None}
    since = state.get("idle_since")
    last = state.get("last_tick")
    if since is None or last is None or not 0 <= uptime - last <= cfg["max_tick_gap_seconds"]:
        since = uptime
    new = {"last_tick": uptime, "idle_since": since}
    if requested or uptime - since >= cfg["idle_minutes"] * 60:
        return "STOP", {}, new
    return "IDLE", {}, new


# --- probes -----------------------------------------------------------------------------------

def run(*cmd, timeout=15):
    return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          universal_newlines=True, timeout=timeout, check=True).stdout


def imds(path):
    base = "http://169.254.169.254/latest/"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(base + "api/token", method="PUT",
                                 headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"})
    token = opener.open(req, timeout=3).read().decode()
    req = urllib.request.Request(base + path, headers={"X-aws-ec2-metadata-token": token})
    try:
        return opener.open(req, timeout=3).read().decode().strip()
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def probe_bootstrap():
    if os.path.exists("/var/lib/agent-bootstrap-done"):
        return IDLE, "done"
    return UNKNOWN, "first-boot setup has not finished"


def probe_leases(lease_dir=LEASE_DIR):
    """Held flock = live lease. The kernel drops the lock if the holder dies."""
    held = []
    for name in sorted(os.listdir(lease_dir)):
        # The agent can write here, so never follow links or block on a pipe.
        fd = os.open(os.path.join(lease_dir, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            held.append(name)
        finally:
            os.close(fd)
    return (BUSY, ", ".join(held)) if held else (IDLE, "none")


def probe_updates():
    try:
        f = open(UPDATE_LOCK)
    except FileNotFoundError:
        return IDLE, "none"
    with f:
        try:
            fcntl.flock(f, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return BUSY, "installing updates"
    return IDLE, "none"


Proc = namedtuple("Proc", "pid ppid uid comm cgroup args age")


def processes():
    up, tick = uptime_seconds(), os.sysconf("SC_CLK_TCK")
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            uid = os.stat("/proc/" + pid).st_uid
            with open("/proc/%s/comm" % pid) as f:
                comm = f.read().strip()
            with open("/proc/%s/cgroup" % pid) as f:
                cgroup = f.read().strip()
            with open("/proc/%s/cmdline" % pid, "rb") as f:
                args = f.read().decode(errors="replace").rstrip("\0").split("\0")
            with open("/proc/%s/stat" % pid) as f:
                stat = f.read().rsplit(")", 1)[1].split()  # from field 3, the state
        except (FileNotFoundError, ProcessLookupError):
            continue  # exited while we looked
        if stat[0] == "Z":
            continue  # already exited, just not collected yet
        yield Proc(int(pid), int(stat[1]), uid, comm, cgroup, args, up - int(stat[19]) / tick)


def probe_sessions():
    """People and tools attached now: SSM shells and commands, tmux, and logind sessions."""
    found = set()
    for comm in (p.comm for p in processes()):
        if comm.startswith(("ssm-session-wor", "ssm-document-wo")) or comm.startswith("tmux"):
            found.add(comm)
    for s in json.loads(run("loginctl", "list-sessions", "--output=json") or "[]"):
        found.add("login:%s" % s.get("user"))
    return (BUSY, ", ".join(sorted(found))) if found else (IDLE, "none")


AGENT_CLIS = {"claude", "codex", "codex-code-mode", "opencode", "opencode-pty", "vibe-acp"}
SHELLS = {"bash", "sh", "dash", "zsh", "fish"}


T3_RUNTIME = "/home/agent/.t3/runtime/"

# T3 keeps its browser open after the last tab is closed. Whatever is driving it counts by itself.
T3_BROWSER = "/home/agent/.t3/tools/chrome-headless-shell/"


CONTAINER = re.compile(r"/docker-[0-9a-f]{64}\.scope(/|$)")


def is_prompt(p):
    """A shell with no command: an open terminal, busy only if something runs in it."""
    return p.comm in SHELLS and all(x in ("-i", "-l", "-il", "--login") for x in p.args[1:])


def in_terminal(p, by_pid):
    p = by_pid.get(p.ppid)
    while p and not p.args[0].startswith(T3_RUNTIME):
        if is_prompt(p):
            return True
        p = by_pid.get(p.ppid)
    return False


def is_work(p, by_pid, cfg):
    """Does this process of the agent user mean work is happening?

    Inside T3 only its own parts and idle agent programs are ignored, because T3's records say
    whether those are busy. What people and agents start from there still counts.
    """
    unit = p.cgroup.rsplit("/", 1)[-1]
    if unit in cfg["quiet_units"]:
        return False
    if cfg["docker"] and CONTAINER.search(p.cgroup):  # probe_docker says whether its container counts
        return False
    if not cfg["t3"]:
        return True
    if unit.startswith("app-org.chromium.Chromium-") and p.args[0].startswith(T3_BROWSER):
        return False
    if unit == "t3code.service":  # T3 itself, its helpers, and the terminals opened in it
        if p.args[0].startswith(T3_RUNTIME) or is_prompt(p):
            return False
        if p.args[1:2] == ["-c"] and p.args[2].startswith("read -r _ <&4"):  # T3's agent launcher
            return False
        # T3 checks for updates and the like all day; those must not keep restarting the idle window.
        return in_terminal(p, by_pid) or p.age >= cfg["t3_helper_seconds"]
    if unit.startswith("t3code-terminal-") and is_prompt(p):
        return False
    if "/app-t3code-agents.slice/" in p.cgroup:
        return p.comm not in AGENT_CLIS and p.args != ["sleep", "2147483647"]
    return True


def probe_agent_processes(cfg):
    """Anything else the agent user is running: builds, dev servers, stray background jobs."""
    uid = pwd.getpwnam(cfg["agent_user"]).pw_uid
    by_pid = {p.pid: p for p in processes()}
    found = sorted({p.comm for p in by_pid.values() if p.uid == uid and is_work(p, by_pid, cfg)})
    return (BUSY, ", ".join(found[:8])) if found else (IDLE, "none")


def probe_packages():
    """apt and dpkg use fcntl locks; read /proc/locks rather than taking them ourselves."""
    inodes = {}
    for path in ("/var/lib/dpkg/lock", "/var/lib/dpkg/lock-frontend", "/var/lib/apt/lists/lock",
                 "/var/cache/apt/archives/lock"):
        if os.path.exists(path):
            inodes[os.stat(path).st_ino] = path
    with open("/proc/locks") as f:
        held = [inodes[int(m.group(1))] for m in re.finditer(r" [0-9a-f]+:[0-9a-f]+:(\d+) ", f.read())
                if int(m.group(1)) in inodes]
    return (BUSY, ", ".join(sorted(set(held)))) if held else (IDLE, "none")


def probe_docker(cfg):
    """Containers set to restart by themselves, such as a project's database, come back when the machine does,
    so they do not hold it. One that vanishes between the two commands makes the second fail: unknown, so busy."""
    uid = pwd.getpwnam(cfg["agent_user"]).pw_uid
    docker = ("runuser", "-u", cfg["agent_user"], "--", "env", "DOCKER_HOST=unix:///run/user/%d/docker.sock" % uid, "docker")
    ids = run(*docker, "ps", "-q").split()
    if not ids:
        return IDLE, "none"
    policies = run(*docker, "inspect", "--type", "container", "--format", "{{.HostConfig.RestartPolicy.Name}}", *ids).splitlines()
    if len(policies) != len(ids):
        return UNKNOWN, "cannot read the containers' settings"
    held = sum(p.strip() not in ("always", "unless-stopped") for p in policies)
    return (BUSY, "%d running" % held) if held else (IDLE, "only ones that restart by themselves")


V2 = "orchestration_v2_"
LIVE_THREAD = ("thread_id NOT IN (SELECT thread_id FROM " + V2 + "projection_threads"
               " WHERE deleted_at IS NOT NULL)")


def unfinished(table, finished):
    """Rows whose status is not one we know to be final, so a status added later still holds."""
    return "SELECT count(*) FROM %s WHERE coalesce(status, '') NOT IN (%s)" % (
        table, ", ".join("'%s'" % f for f in finished))


T3_WORK = (  # label, query; statuses are from T3 0.1.18
    ("waiting for your answer or approval",
     unfinished(V2 + "projection_runtime_requests", ("resolved", "expired", "cancelled"))
     + " AND " + LIVE_THREAD),
    ("agent run",
     unfinished(V2 + "projection_runs",
                ("completed", "interrupted", "failed", "cancelled", "rolled_back"))
     + " AND " + LIVE_THREAD),
    ("subagent",
     unfinished(V2 + "projection_subagents",
                ("completed", "interrupted", "failed", "cancelled", "idle"))
     + " AND " + LIVE_THREAD),
    ("background task",
     "SELECT count(*) FROM " + V2 + "projection_provider_threads WHERE (CASE WHEN json_valid(payload_json)"
     " THEN coalesce(json_array_length(payload_json, '$.pendingBackgroundTasks'), 0) ELSE 1 END) > 0 AND "
     + LIVE_THREAD),
    ("queued step",
     unfinished(V2 + "effect_outbox", ("succeeded", "failed", "cancelled")) + " AND " + LIVE_THREAD),
    ("workflow",
     unfinished("workflow_runs", ("completed", "stopped", "skipped", "cancelled"))),
    ("scheduled task due",
     "SELECT count(*) FROM scheduled_tasks WHERE enabled <> 0 AND"
     " (last_run_status = 'running' OR next_run_at <= :soon)"),
)


def read_t3(path, soon):
    """What T3 still has to do, in one consistent read. A missing table or column raises."""
    db = sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=5, isolation_level=None)
    try:
        db.execute("BEGIN")
        found = [(label, db.execute(q, {"soon": soon} if ":soon" in q else {}).fetchone()[0])
                 for label, q in T3_WORK]
    finally:
        db.close()
    return ["%d %s" % (n, label) for label, n in found if n]


def probe_t3(cfg):
    # Ubuntu 24.04's systemd-inhibit has no JSON output, so ask logind itself.
    # Each lock is [what, who, why, mode, uid, pid].
    locks = json.loads(run("busctl", "--json=short", "call", "org.freedesktop.login1",
                           "/org/freedesktop/login1", "org.freedesktop.login1.Manager",
                           "ListInhibitors"))["data"][0]
    locked = any(lock[1] == "T3 Code" for lock in locks)
    # T3 drops its lock while a thread waits for a person, so its records have the last word.
    # They are only current while T3 is running.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    opener.open(cfg["t3_url"], timeout=5).read()
    soon = time.strftime("%Y-%m-%dT%H:%M:%S.999Z",
                         time.gmtime(time.time() + cfg["schedule_lead_minutes"] * 60))
    # The agent owns the database, so read it with the agent's rights, not root's.
    todo = json.loads(run("runuser", "-u", cfg["agent_user"], "--", "/usr/bin/python3", "-I",
                          os.path.abspath(__file__), "--read-t3", cfg["t3_db"], soon))
    if locked:
        todo.append("agents are working")
    return (BUSY, ", ".join(todo)) if todo else (IDLE, "no open work")


def gather(cfg):
    now = time.time()
    checks = {
        "bootstrap": probe_bootstrap,
        "keep_warm": lambda: keep_warm(imds("meta-data/tags/instance/KeepWarmUntil"), now,
                                       cfg["keep_warm_max_hours"]),
        "leases": probe_leases,
        "sessions": probe_sessions,
        "processes": lambda: probe_agent_processes(cfg),
        "packages": probe_packages,
        "updates": probe_updates,
    }
    if cfg["docker"]:
        checks["docker"] = lambda: probe_docker(cfg)
    if cfg["t3"]:
        checks["t3"] = lambda: probe_t3(cfg)
    results = {}
    for name, check in checks.items():
        try:
            results[name] = check()
        except Exception as e:  # a probe that breaks must hold the host, never release it
            results[name] = (UNKNOWN, "%s: %s" % (type(e).__name__, e))
    return results


# --- main -------------------------------------------------------------------------------------

def uptime_seconds():
    with open("/proc/uptime") as f:
        return float(f.read().split()[0])


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


def drain_and_stop(cfg, why):
    """Close the doors, look once more, then power off. Any doubt reopens and carries on."""
    open(DRAINING, "w").close()  # ws-lease refuses new leases from here on
    served = False
    try:
        if cfg["tailscale_serve"]:
            run("tailscale", "serve", "--https=443", "off")
            served = True
        time.sleep(5)
        probes = gather(cfg)
        holding = {k: v for k, v in probes.items() if v[0] != IDLE}
        if not holding:
            print("STOPPING: %s" % why, flush=True)
            os.sync()
            run("systemctl", "poweroff", "--no-block")
            return True
        print("DRAIN CANCELLED: %s" % holding, flush=True)
    except Exception as e:
        print("DRAIN FAILED, staying up: %s" % e, flush=True)
    if served:
        run("tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3773")
    os.unlink(DRAINING)
    return False


def main():
    cfg = dict(DEFAULTS)
    with open(CONFIG) as f:
        cfg.update(json.load(f))
    os.makedirs(RUN_DIR, exist_ok=True)
    if os.path.exists(DRAINING):  # ticks never overlap, so this is from one that was killed
        os.unlink(DRAINING)
    state_path = RUN_DIR + "/state.json"
    try:
        with open(state_path) as f:
            state = json.load(f)
    except (FileNotFoundError, ValueError):
        state = {}

    try:
        cfg["mode"], cfg["idle_minutes"] = idle_setting(imds("meta-data/tags/instance/IdleStop"), cfg)
    except Exception as e:
        print("cannot read IdleStop, so not stopping: %s" % e)
        cfg["mode"] = "log-only"
    setting = [cfg["mode"], cfg["idle_minutes"]]
    if state.get("setting") != setting:  # a new setting starts a new window, never an instant stop
        state = {}

    probes = gather(cfg)
    up = uptime_seconds()
    try:
        requested = stop_requested(imds("meta-data/tags/instance/StopRequested"), time.time(),
                                   time.time() - up, cfg["stop_request_valid_minutes"])
    except Exception:
        requested = False
    verdict, holding, new = decide(probes, state, up, requested, cfg)
    idle_for = 0 if new["idle_since"] is None else int(up - new["idle_since"])
    write_json(state_path, dict(new, setting=setting))
    write_json(RUN_DIR + "/status.json", {
        "verdict": verdict, "mode": cfg["mode"], "idle_seconds": idle_for,
        "idle_limit_seconds": cfg["idle_minutes"] * 60, "stop_requested": requested,
        "holding": holding, "checked_at": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    })
    why = "stop requested" if requested else "idle for %d min" % (idle_for // 60)
    if should_stop(verdict, cfg["mode"], requested):
        if not drain_and_stop(cfg, why):
            write_json(state_path, {"last_tick": up, "idle_since": None})
    elif verdict == "STOP":
        print("WOULD STOP (%s): %s" % (cfg["mode"], why))
    elif verdict == "IDLE":
        print("IDLE %ds of %ds" % (idle_for, cfg["idle_minutes"] * 60))
    else:
        print("BUSY " + "; ".join("%s=%s (%s)" % (k, v[0], v[1]) for k, v in holding.items()))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--read-t3"]:
        print(json.dumps(read_t3(sys.argv[2], sys.argv[3])))
        sys.exit(0)
    sys.exit(main())
