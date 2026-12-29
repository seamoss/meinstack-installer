"""Leaves the idle guard's latest reading in Parameter Store for the phone page: phone_report.py <region> <name>.
Runs as root once a minute. The page treats a report that is old or missing as "can't tell"."""
import json
import sys

STATUS = "/run/agent-guard/status.json"


def report(s):
    """Small enough for a free parameter (4 KB), whatever the machine is running."""
    holding = {k: [v[0], str(v[1])[:200]] for k, v in list(s["holding"].items())[:12]}
    keep = ("mode", "idle_seconds", "idle_limit_seconds", "checked_at")
    text = json.dumps(dict({k: s[k] for k in keep}, holding=holding))
    if len(text) > 4000:
        text = json.dumps(dict({k: s[k] for k in keep}, holding={k: [v[0], ""] for k, v in holding.items()}))
    return text


if __name__ == "__main__":
    import boto3
    with open(STATUS) as f:
        text = report(json.load(f))
    boto3.client("ssm", region_name=sys.argv[1]).put_parameter(Name=sys.argv[2], Value=text, Type="String", Overwrite=True)
