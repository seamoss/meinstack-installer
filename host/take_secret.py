"""Prints one secret from Parameter Store and deletes it there. Runs as root: take_secret.py <region> <name>.
Deleting comes last, so a run that is cut off can be repeated."""
import sys

import boto3

region, name = sys.argv[1:3]
ssm = boto3.client("ssm", region_name=region)
value = ssm.get_parameter(Name=name, WithDecryption=True)["Parameter"]["Value"]
sys.stdout.write(value)
sys.stdout.flush()
ssm.delete_parameter(Name=name)
