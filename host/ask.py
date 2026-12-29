"""Something only the owner can do in a browser: join Tailscale, or sign an agent in with their plan.

Runs in the background on the machine: ask.py <kind> <folder>. It starts the tool's own sign-in, and
keeps <folder>/<kind>.json saying what the owner should open, for the setup page to show:
  {"state": "starting|waiting|done|failed", "url", "code", "paste", "message"}
"paste" means the site gives the owner a code to bring back; it arrives in <folder>/<kind>.code.
Tailscale's kinds run as root, the rest as the agent user.
"""
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time

LIMIT = 14 * 60  # the sites' own codes last 15 minutes
CODE = re.compile(r"(?<![\w-])[A-Z0-9]{4}-[A-Z0-9]{4,5}(?![\w-])")
URL = re.compile(r"https://[^\s\x1b\x07\"'<>]+")
ANSI = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[A-Za-z]")


class Card:
    def __init__(self, folder, kind):
        self.path, self.code_path = "%s/%s.json" % (folder, kind), "%s/%s.code" % (folder, kind)
        self.data = {"state": "starting"}
        self.show()

    def show(self, **new):
        self.data.update(new)
        with open(self.path + ".new", "w") as f:
            json.dump(self.data, f)
        os.replace(self.path + ".new", self.path)

    def pasted(self):
        try:
            with open(self.code_path) as f:
                code = f.read().strip()
            os.unlink(self.code_path)
            return code
        except FileNotFoundError:
            return None


def listen(stream):
    """Everything the tool prints, as it comes. Prompts have no line end, so read what is there."""
    q = queue.Queue()

    def pump():
        while True:
            part = os.read(stream.fileno(), 4096)
            q.put(part.decode(errors="replace"))
            if not part:
                return
    threading.Thread(target=pump, daemon=True).start()
    return q


def tool(card, cmd, paste=False, wants_code=False, only=""):
    """Runs a sign-in that prints a link, and shows it. `only` is what the right link starts with."""
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE if paste else subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    said, q, end = "", listen(p.stdout), time.time() + LIMIT
    while True:
        try:
            part = q.get(timeout=0.5)
            if not part:
                break
            said = ANSI.sub("", said + part)
        except queue.Empty:
            pass
        url = next((u for u in URL.findall(said) if u.startswith(only)), None)
        code = CODE.search(said)
        if url and card.data["state"] == "starting" and (code or not wants_code) and said.split(url, 1)[1]:
            card.show(state="waiting", url=url, code=code.group(0) if wants_code else None, paste=paste)
        if paste:
            given = card.pasted()
            if given:
                p.stdin.write((given + "\n").encode())
                p.stdin.flush()
        if time.time() > end:
            p.kill()
            return False, "Nobody signed in within 15 minutes."
    ok = p.wait(30) == 0
    lines = [l.strip() for l in said.replace("\r", "\n").splitlines() if l.strip()]
    return ok, None if ok else (lines[-1][-200:] if lines else "The sign-in stopped.").replace("Paste code here if prompted > ", "")


# --- Tailscale, as root ---------------------------------------------------------------------------

def tailscale_status():
    return json.loads(subprocess.run(["tailscale", "status", "--json"], stdout=subprocess.PIPE, timeout=20).stdout)


def tailscale(card):
    up = subprocess.Popen(["tailscale", "up", "--hostname=" + os.environ["HOSTNAME_WANTED"]], stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    end = time.time() + LIMIT
    while time.time() < end:
        s = tailscale_status()
        if s["BackendState"] == "Running":
            return True, None
        if s["BackendState"] == "NeedsMachineAuth":
            card.show(state="waiting", url="https://login.tailscale.com/admin/machines",
                      message="Your network approves new machines by hand. Open the machine list and approve this one.")
        elif s.get("AuthURL"):
            card.show(state="waiting", url=s["AuthURL"])
        elif up.poll() not in (None, 0):
            return False, "Tailscale did not start the sign-in."
        time.sleep(1.5)
    return False, "Nobody signed in within 15 minutes."


def https(card):
    """Needs MagicDNS and HTTPS on in the network. Both are one press for the owner, once."""
    end = time.time() + LIMIT
    while not tailscale_status()["CurrentTailnet"]["MagicDNSEnabled"]:
        if time.time() > end:
            return False, "MagicDNS is still off."
        card.show(state="waiting", url="https://login.tailscale.com/admin/dns", message="Press Enable MagicDNS near the bottom of that page.")
        time.sleep(3)
    card.show(state="starting", url=None, message=None)
    return tool(card, ["tailscale", "serve", "--bg", "--https=443", "http://127.0.0.1:3773"], only="https://login.tailscale.com/")


# --- the agents, as the agent user ------------------------------------------------------------------

def github(card):
    ok, why = tool(card, ["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], wants_code=True, only="https://github.com/")
    if ok:
        subprocess.run(["gh", "auth", "setup-git"], check=False)
    return ok, why


def mistral(card, program=None):
    """Mistral's program speaks JSON lines. It gives a link that already holds the code, then waits."""
    program = program or os.environ["VIBE"]
    p = subprocess.Popen([program], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, bufsize=1)
    timer = threading.Timer(LIMIT, p.kill)
    timer.daemon = True
    timer.start()

    def call(n, method, params):
        p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": n, "method": method, "params": params}) + "\n")
        for line in p.stdout:
            m = json.loads(line)
            if m.get("id") == n and "method" not in m:
                if "error" in m:
                    raise RuntimeError(m["error"].get("message") or "Mistral refused the sign-in.")
                return m["result"]
        raise RuntimeError("Nobody signed in within 15 minutes.")
    try:
        call(1, "initialize", {"protocolVersion": 1, "clientInfo": {"name": "meinstack", "version": "1"},
                               "clientCapabilities": {"_meta": {"browser-auth-delegated": True}}})
        way = "browser-auth-delegated"
        got = call(2, "authenticate", {"methodId": way})["_meta"][way]
        card.show(state="waiting", url=got["signInUrl"], code=got.get("userCode"))
        end = call(3, "authenticate", {"methodId": way, "_meta": {"action": "complete", "attemptId": got["attemptId"]}})["_meta"][way]
        return end.get("status") == "completed", None if end.get("status") == "completed" else "Mistral did not finish the sign-in."
    except (RuntimeError, KeyError, BrokenPipeError) as e:
        return False, str(e)[:200]
    finally:
        timer.cancel()
        p.kill()


KINDS = {
    "tailscale": tailscale, "https": https, "github": github, "mistral": mistral,
    "claude": lambda card: tool(card, ["claude", "auth", "login", "--claudeai"], paste=True, only="https://"),
    "codex": lambda card: tool(card, ["codex", "login", "--device-auth"], wants_code=True, only="https://auth.openai.com/"),
}


def main(kind, folder):
    os.umask(0o077)
    card = Card(folder, kind)
    try:
        ok, why = KINDS[kind](card)
    except Exception as e:
        ok, why = False, "%s: %s" % (type(e).__name__, str(e)[:200])
    card.show(state="done" if ok else "failed", message=why, url=None, code=None, paste=False)


if __name__ == "__main__":
    main(*sys.argv[1:3])
    os._exit(0)  # do not wait for a timer or a reader
