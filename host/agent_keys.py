"""Puts the owner's keys where each agent looks for them, and tells T3 which agents to offer.
Runs as the agent user while T3 is stopped: agent_keys.py <json file>. Nothing here prints a key.

{"keys": {"claude", "codex", "mistral", "openrouter", "github"}, "agents": ["opencode", "mistral"]}"""
import json
import os
import subprocess
import sys

HOME = os.path.expanduser("~")
ENV = HOME + "/.t3/service.env"
SETTINGS = HOME + "/.t3/userdata/settings.json"
BASE = {"T3CODE_HOST": "127.0.0.1", "T3CODE_PORT": "3773", "DOCKER_HOST": "unix:///run/user/2000/docker.sock",
        "DISABLE_AUTOUPDATER": "1"}
PROVIDERS = {  # Claude and Codex are on in T3 already
    "opencode": ("opencode", {"driver": "opencode", "enabled": True}),
    "mistral": ("acpRegistry_mistral_vibe", {"driver": "acpRegistry", "displayName": "Mistral Vibe", "enabled": True,
                                              "config": {"agentId": "mistral-vibe", "distribution": "auto"}}),
}


def claude_setting(key):
    """Claude takes a subscription token and an API key under different names."""
    return "CLAUDE_CODE_OAUTH_TOKEN" if key.startswith("sk-ant-oat") else "ANTHROPIC_API_KEY"


def settings(keys, before=()):
    """What was there stays, so running the setup again with one new key does not lose the others."""
    out = dict(BASE, **dict(before))
    if keys.get("claude"):
        out.pop("CLAUDE_CODE_OAUTH_TOKEN", None)
        out.pop("ANTHROPIC_API_KEY", None)
        out[claude_setting(keys["claude"])] = keys["claude"]
    for name, setting in (("mistral", "MISTRAL_API_KEY"), ("openrouter", "OPENROUTER_API_KEY")):
        if keys.get(name):
            out[setting] = keys[name]
    return out


def read_env(path):
    try:
        with open(path) as f:
            return dict(line.rstrip("\n").split("=", 1) for line in f if "=" in line)
    except FileNotFoundError:
        return {}


def write(path, text):
    os.umask(0o077)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".new", "w") as f:
        f.write(text)
    os.replace(path + ".new", path)


def offer(agents):
    try:
        with open(SETTINGS) as f:
            data = json.load(f)
    except FileNotFoundError:
        data = {}
    for a in agents:
        name, provider = PROVIDERS[a]
        data.setdefault("providerInstances", {}).setdefault(name, provider)["enabled"] = True
    write(SETTINGS, json.dumps(data, indent=2) + "\n")


def login(name, cmd, key):
    p = subprocess.run(cmd, input=key + "\n", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       universal_newlines=True, timeout=60)
    print("%s: %s" % (name, "signed in" if p.returncode == 0 else "the key was not accepted; sign in from T3's terminal"))
    return p.returncode == 0


def main(path):
    with open(path) as f:
        given = json.loads(f.read() or "{}")
    keys = given.get("keys", {})
    write(ENV, "".join("%s=%s\n" % kv for kv in settings(keys, read_env(ENV)).items()))
    if given.get("agents"):
        offer(given["agents"])
    for name in ("claude", "mistral", "openrouter"):
        if keys.get(name):
            print("%s: key saved" % {"claude": "Claude", "mistral": "Mistral", "openrouter": "OpenRouter"}[name])
    if keys.get("codex"):
        login("Codex", ["codex", "login", "--with-api-key"], keys["codex"])
    if keys.get("github") and login("GitHub", ["gh", "auth", "login", "--hostname", "github.com", "--with-token"], keys["github"]):
        subprocess.run(["gh", "auth", "setup-git"], check=False)


if __name__ == "__main__":
    main(sys.argv[1])
