#!/usr/bin/env python3
"""Keeps the agent harnesses, T3, Tailscale and Docker on their latest stable release.

Runs as root every two minutes from a systemd timer, and looks for new versions every four hours the
machine is on, including soon after it starts. There are two groups:
  harness  Claude Code, Codex and OpenCode. New models need a current one, so these never wait. Each version gets
           its own folder and a link is switched, so working agents are not disturbed.
  rest     T3, Tailscale, Docker and gh. Restarting these interrupts work, so they are installed only
           when the idle guard has seen nothing running for ten minutes.
While installing, it holds a lock the guard reads, so the guard cannot power the machine off halfway.

Not updated here: Ubuntu's own packages (unattended-upgrades does that), and Node and pnpm, which
install-tools.sh pins.

To hold something back, as root: echo '{"skip": ["t3"]}' > /etc/workstation-update.json
"""
import base64
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

import agent_guard as guard

CONFIG = "/etc/workstation-update.json"
STATE = "/var/lib/workstation-update/state.json"
QUIET_SECONDS = 600  # shorter than the guard's shortest idle window, so updates come before a stop
EVERY, RETRY = 4 * 3600, 3600
HOME = "/home/agent"
BIN, HARNESSES = "/usr/local/bin", "/opt/harness"
DOCKER = ["docker-ce", "docker-ce-cli", "docker-ce-rootless-extras", "containerd.io",
          "docker-buildx-plugin", "docker-compose-plugin"]
APT = ["apt-get", "-q", "-y", "-o", "DPkg::Lock::Timeout=300",
       "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"]
AS_AGENT = ["runuser", "-u", "agent", "--", "env", "-i", "HOME=" + HOME, "USER=agent", "LOGNAME=agent",
            "SHELL=/bin/bash", "LANG=C.UTF-8", "XDG_RUNTIME_DIR=/run/user/2000",
            "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus",
            "PATH=%s/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" % HOME]


def sh(cmd, timeout=900):
    with tempfile.TemporaryDirectory() as home:  # nothing of root's is left behind or picked up
        env = {"HOME": home, "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C.UTF-8",
               "DEBIAN_FRONTEND": "noninteractive", "NEEDRESTART_SUSPEND": "1"}
        p = subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           universal_newlines=True, timeout=timeout, env=env, cwd="/")
    if p.returncode:
        raise RuntimeError("%s failed: %s" % (" ".join(cmd[:2]), p.stdout.strip()[-400:]))
    return p.stdout


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "workstation-update"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def version(text):
    """The first plain x.y.z in the text. Betas and nightlies are refused, not rounded down."""
    m = re.search(r"(?<![\w.])v?(\d+\.\d+\.\d+)(?![\w.+-])", text)
    if not m:
        raise ValueError("no stable version in %r" % text[:80])
    return m.group(1)


def newer(want, have):
    return tuple(map(int, want.split("."))) > tuple(map(int, have.split(".")))


def npm_latest(package):
    return json.loads(fetch("https://registry.npmjs.org/%s/latest" % package.replace("/", "%2F")))


def read_json(path):
    with open(path) as f:
        return json.load(f)


# --- what is out of date: each returns (have, want, function that installs it), or None ----------

def installed(name):
    return version(sh(["/usr/local/bin/" + name, "--version"], 60))


def switch_to(name, want, unpack):
    """Install a harness beside the old one, then switch the link once the new one has shown it runs.
    Agents already working keep the copy they started with; new sessions get the new one."""
    base = HARNESSES + "/" + name
    final = base + "/" + want
    os.makedirs(base, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=base, prefix=".new-") as new:
        os.chmod(new, 0o755)
        program = unpack(new)
        if want not in sh([new + "/" + program, "--version"], 60):
            raise RuntimeError("the new copy does not report version " + want)
        shutil.rmtree(final, ignore_errors=True)  # left by an attempt that never got linked
        shutil.copytree(new, final, symlinks=True)
    link = BIN + "/." + name + ".new"
    if os.path.lexists(link):
        os.unlink(link)
    os.symlink(final + "/" + program, link)
    os.replace(link, BIN + "/" + name)
    prune(base, want)


def prune(base, current):
    """Keep the current version, the one before it, and any that is still running."""
    using = set()
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            using.add(os.readlink("/proc/%s/exe" % pid))
        except OSError:
            continue
    old = sorted((v for v in os.listdir(base) if re.fullmatch(r"\d+\.\d+\.\d+", v) and v != current),
                 key=lambda v: tuple(map(int, v.split("."))))
    for v in old[:-1]:
        folder = os.path.realpath(base + "/" + v) + "/"
        if not any(exe.startswith(folder) for exe in using):
            shutil.rmtree(folder)


def check_npm(name, package):
    have, want = installed(name), version(npm_latest(package)["version"])

    def unpack(folder):
        # npm checks the download against the registry's checksum.
        sh(["npm", "install", "--prefix", folder, "--no-fund", "--no-audit", "%s@%s" % (package, want)])
        return "node_modules/.bin/" + name
    return have, want, lambda: switch_to(name, want, unpack)


def extract(archive, member, target):
    with tarfile.open(fileobj=io.BytesIO(archive)) as t, open(target, "wb") as out:
        shutil.copyfileobj(t.extractfile(member), out)
    os.chmod(target, 0o755)


def check_opencode():
    if not os.path.exists(BIN + "/opencode"):  # the owner did not choose it
        return None
    latest = npm_latest("@opencode/cli-linux-x64")
    want = version(latest["version"])

    def unpack(folder):
        data = fetch(latest["dist"]["tarball"])
        if "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode() != latest["dist"]["integrity"]:
            raise RuntimeError("the download does not match its checksum")
        extract(data, "package/bin/opencode", folder + "/opencode")
        return "opencode"
    return installed("opencode"), want, lambda: switch_to("opencode", want, unpack)


def check_gh():
    have = installed("gh")
    release = json.loads(fetch("https://api.github.com/repos/cli/cli/releases/latest"))
    want = version(release["tag_name"])

    def install():
        folder = "gh_%s_linux_amd64" % want
        asset = next(a for a in release["assets"] if a["name"] == folder + ".tar.gz")
        data = fetch(asset["browser_download_url"])
        if "sha256:" + hashlib.sha256(data).hexdigest() != asset["digest"]:
            raise RuntimeError("the download does not match its checksum")
        new = BIN + "/.gh.new"
        try:
            extract(data, folder + "/bin/gh", new)
            sh([new, "--version"], 60)
            os.replace(new, BIN + "/gh")
        finally:
            if os.path.exists(new):
                os.unlink(new)
    return have, want, install


def apt_pending(simulated):
    """{package: (have, want)} from the output of apt-get -s."""
    return {m.group(1): (m.group(2), m.group(3)) for m in
            re.finditer(r"^Inst (\S+) \[([^\]]+)\] \((\S+)", simulated, re.M)}


def check_apt(packages):
    pending = apt_pending(sh(APT + ["-s", "install", "--only-upgrade"] + packages))
    if not pending:
        return None
    first = next((p for p in packages if p in pending), next(iter(pending)))

    def install():
        sh(APT + ["install", "--only-upgrade"] + packages)
        if packages is DOCKER:
            sh(AS_AGENT + ["systemctl", "--user", "restart", "docker.service"], 120)
        else:
            sh(["systemctl", "is-active", "tailscaled"], 60)
    return pending[first] + (install,)


def t3_version():
    return version(read_json(HOME + "/.t3/runtime/service-state.json")["activeVersion"])


BACKUP = """
import os, sqlite3, sys
os.umask(0o077)
os.makedirs(os.path.dirname(sys.argv[2]), exist_ok=True)
if os.path.exists(sys.argv[2]): os.unlink(sys.argv[2])
a, b = sqlite3.connect("file:%s?mode=ro" % sys.argv[1], uri=True), sqlite3.connect(sys.argv[2])
a.backup(b)
"""


def check_t3():
    have, want = t3_version(), version(npm_latest("t3")["version"])

    def install():
        cfg = guard_config()
        # A new version may change the database in ways the old one cannot read. Keep the last copy.
        sh(AS_AGENT + ["/usr/bin/python3", "-I", "-c", BACKUP, cfg["t3_db"],
                       HOME + "/.local/state/meinstack/t3-before-update.sqlite"])
        # T3 checks its own download against the release's checksums.
        sh(AS_AGENT + ["t3", "update", "--yes", want])
        problem = None
        for _ in range(36):
            time.sleep(5)
            try:
                if t3_version() == want:
                    guard.probe_t3(cfg)  # T3 answers, and the guard can still read its records
                    return
                problem = "still on %s" % t3_version()
            except Exception as e:
                problem = "%s: %s" % (type(e).__name__, e)
        raise RuntimeError("after updating to %s, T3 is not answering or the idle guard cannot read it, so the "
                           "machine will not stop by itself (%s)" % (want, problem))
    return have, want, install


HARNESS = [
    ("claude", lambda: check_npm("claude", "@anthropic-ai/claude-code")),
    ("codex", lambda: check_npm("codex", "@openai/codex")),
    ("opencode", check_opencode),
]
REST = [
    ("gh", check_gh),
    ("docker", lambda: check_apt(DOCKER)),
    ("tailscale", lambda: check_apt(["tailscale"])),
    ("t3", check_t3),  # last: the one people notice, and the likeliest to need a look afterwards
]


# --- when -----------------------------------------------------------------------------------------

def guard_config():
    return dict(guard.DEFAULTS, **read_json(guard.CONFIG))


def long_quiet(status, now):
    """Has the guard, looking just now, seen nothing running for long enough?"""
    return (status["verdict"] in ("IDLE", "STOP") and status["idle_seconds"] >= QUIET_SECONDS
            and -5 <= now - guard.parse_utc(status["checked_at"]) <= 150)


def quiet_now():
    """Look again ourselves. Keep-on time means "do not stop", not "do not update"."""
    return all(v[0] == guard.IDLE for k, v in guard.gather(guard_config()).items()
               if k not in ("updates", "keep_warm"))


def find(skip, checks):
    pending, errors = [], []
    for name, check in checks:
        if name in skip:
            continue
        try:
            found = check()
            if found and (name in ("docker", "tailscale") or newer(found[1], found[0])):
                pending.append((name,) + found)
        except Exception as e:  # one site being down must not stop the others
            errors.append("%s: %s" % (name, e))
    return pending, errors


def install(pending, quiet):
    """Returns (what was installed, errors, whether it got to the end)."""
    done, errors = [], []
    with open(guard.UPDATE_LOCK, "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Lock first, then look, as ws-lease does: the guard marks draining, then looks for locks.
        if os.path.exists(guard.DRAINING):
            return done, errors, False
        for name, have, want, apply in pending:
            if not quiet():  # someone started working; the rest can wait
                return done, errors, False
            try:
                print("updating %s from %s to %s" % (name, have, want), flush=True)
                apply()
                done.append((name, have, want))
            except Exception as e:
                errors.append("%s: %s" % (name, e))
    return done, errors, True


def stamp(t):
    return dt.datetime.fromtimestamp(t, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def update(group, checks, quiet, state, skip, now):
    """One group's turn. Returns its errors."""
    errors = []
    if group == "rest":
        try:
            sh(APT + ["update"])
        except Exception as e:
            errors.append("apt: %s" % e)
    pending, more = find(skip, checks)
    errors += more
    done, more, finished = install(pending, quiet) if pending else ([], [], True)
    errors += more
    state.setdefault("updated", {}).update({n: {"from": a, "to": b, "at": stamp(time.time())} for n, a, b in done})
    mine = state.setdefault(group, {})
    mine["errors"] = errors
    if finished:
        mine.update(checked_at=stamp(now), next=now + (RETRY if errors else EVERY))
    print("%s: %s" % (group, "; ".join(errors) or ("up to date" if finished else "will finish later")), flush=True)
    return errors


def main():
    now = time.time()
    try:
        state = read_json(STATE)
    except (FileNotFoundError, ValueError):
        state = {}
    try:
        quiet = long_quiet(read_json(guard.RUN_DIR + "/status.json"), now)
    except (FileNotFoundError, ValueError, KeyError):
        quiet = False
    skip = read_json(CONFIG).get("skip", []) if os.path.exists(CONFIG) else []
    errors = []
    for group, checks, allowed, look in (("harness", HARNESS, True, lambda: True), ("rest", REST, quiet, quiet_now)):
        if not allowed or now < state.get(group, {}).get("next", 0):
            continue
        errors += update(group, checks, look, state, skip, now)
        state["skipped"] = skip
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        guard.write_json(STATE, state)
    return 1 if errors else 0


if __name__ == "__main__":
    if sys.argv[1:] == ["--check"]:  # only look; needs no root
        found, problems = find([], HARNESS + REST)
        print("\n".join(["%s: %s -> %s" % f[:3] for f in found] + problems) or "up to date")
        sys.exit(1 if problems else 0)
    sys.exit(main())
