"""Points OpenCode at Bedrock. Runs as the agent user: opencode_config.py <region> [default model].
Settings the owner changed are kept. Models that only work from another part of the world are hidden."""
import json
import os
import re
import subprocess
import sys

HOME = os.path.expanduser("~")
CONFIG = HOME + "/.config/opencode/opencode.jsonc"
AWS = HOME + "/.aws/config"
ROUTES = {"us", "us-gov", "eu", "apac", "jp", "au", "ca", "in"}


def near(region):
    """The routes that can be called from a region; worldwide ones always can."""
    if region.startswith("us-gov"):
        return {"us-gov"}
    first = region.split("-")[0]
    return {"us": {"us"}, "ca": {"us", "ca"}, "eu": {"eu"}}.get(first) or {
        "ap-northeast-1": {"jp", "apac"}, "ap-northeast-3": {"jp", "apac"}, "ap-southeast-2": {"au", "apac"},
        "ap-southeast-4": {"au", "apac"}, "ap-south-1": {"in", "apac"}}.get(region, {"apac"} if first == "ap" else set())


def hidden(model, region):
    route = re.match(r"[a-z-]+", model).group(0)
    # Claude is refused without a route in front.
    return (route in ROUTES and route not in near(region)) or model.startswith("anthropic.")


def configure(config, region, listed=(), default=None):
    config.setdefault("$schema", "https://opencode.ai/config.json")
    config.setdefault("autoupdate", False)
    config.setdefault("share", "disabled")
    if default:
        config.setdefault("model", "amazon-bedrock/" + default)
    bedrock = config.setdefault("providers", {}).setdefault("amazon-bedrock", {})
    bedrock["settings"] = {"profile": "bedrock", "region": region}
    for m in listed:
        if hidden(m, region):
            bedrock.setdefault("models", {}).setdefault(m, {})["disabled"] = True
    return config


def save(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".new", "w") as f:
        f.write(text)
    os.replace(path + ".new", path)


def main(region, default=None):
    os.umask(0o077)
    if not os.path.exists(AWS):
        save(AWS, "[profile bedrock]\nregion = %s\ncredential_process = /bin/cat /run/agent-bedrock/creds.json\n" % region)
    try:
        with open(CONFIG) as f:
            config = json.load(f)
    except FileNotFoundError:
        config = {}
    save(CONFIG, json.dumps(configure(config, region), indent=2) + "\n")
    out = subprocess.run(["opencode", "models", "--standalone"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                         stdin=subprocess.DEVNULL, universal_newlines=True, timeout=60).stdout
    listed = [line.split("/", 1)[1].strip() for line in out.splitlines() if line.startswith("amazon-bedrock/")]
    save(CONFIG, json.dumps(configure(config, region, listed, default), indent=2) + "\n")


if __name__ == "__main__":
    main(*sys.argv[1:])
