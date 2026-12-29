"""Puts the owner's keys where each agent looks for them. Runs as the agent user: agent_keys.py <json file>.
Nothing here prints a key."""
import json
import os
import subprocess
import sys

HOME = os.path.expanduser("~")
ENV = HOME + "/.t3/service.env"
BASE = {"T3CODE_HOST": "127.0.0.1", "T3CODE_PORT": "3773", "DOCKER_HOST": "unix:///run/user/2000/docker.sock",
        "DISABLE_AUTOUPDATER": "1"}


def claude_setting(key):
    """Claude takes a subscription token and an API key under different names."""
    return "CLAUDE_CODE_OAUTH_TOKEN" if key.startswith("sk-ant-oat") else "ANTHROPIC_API_KEY"


def settings(keys):
    out = dict(BASE)
    if keys.get("claude"):
        out[claude_setting(keys["claude"])] = keys["claude"]
    return out


def write_env(path, values):
    os.umask(0o077)
    with open(path + ".new", "w") as f:
        f.write("".join("%s=%s\n" % kv for kv in values.items()))
    os.replace(path + ".new", path)


def login(name, cmd, key):
    p = subprocess.run(cmd, input=key + "\n", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       universal_newlines=True, timeout=60)
    print("%s: %s" % (name, "signed in" if p.returncode == 0 else "the key was not accepted; sign in from T3's terminal"))
    return p.returncode == 0


def main(path):
    with open(path) as f:
        keys = json.loads(f.read() or "{}")
    write_env(ENV, settings(keys))
    if keys.get("claude"):
        print("Claude: key saved")
    if keys.get("codex"):
        login("Codex", ["codex", "login", "--with-api-key"], keys["codex"])
    if keys.get("github") and login("GitHub", ["gh", "auth", "login", "--hostname", "github.com", "--with-token"], keys["github"]):
        subprocess.run(["gh", "auth", "setup-git"], check=False)


if __name__ == "__main__":
    main(sys.argv[1])
