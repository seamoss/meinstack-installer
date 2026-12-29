#!/usr/bin/env python3
"""Root assumes a limited role and leaves its one-hour keys where only the agent user can read them.
Usage: role_creds.py <role arn> <region> <folder>"""
import json
import os
import sys

import boto3

arn, region, folder = sys.argv[1:]
c = boto3.client("sts", region_name=region).assume_role(RoleArn=arn, RoleSessionName="agent", DurationSeconds=3600)["Credentials"]
fd = os.open(folder + "/creds.tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o640)
os.fchown(fd, 0, int(os.environ.get("AGENT_GID", 2000)))
with os.fdopen(fd, "w") as f:
    json.dump({"Version": 1, "AccessKeyId": c["AccessKeyId"], "SecretAccessKey": c["SecretAccessKey"],
               "SessionToken": c["SessionToken"], "Expiration": c["Expiration"].isoformat()}, f)
os.replace(folder + "/creds.tmp", folder + "/creds.json")
