// Everything we ask of AWS. Runs on the owner's computer with their own login.
import { readFile, appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import * as CF from "@aws-sdk/client-cloudformation";
import * as EC2 from "@aws-sdk/client-ec2";
import * as SSM from "@aws-sdk/client-ssm";
import * as STS from "@aws-sdk/client-sts";
import * as SQ from "@aws-sdk/client-service-quotas";
import * as Pricing from "@aws-sdk/client-pricing";
import * as FreeTier from "@aws-sdk/client-freetier";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { loadSharedConfigFiles } from "@smithy/shared-ini-file-loader";
import { template, secretPath } from "./template.js";

export const SIZES = [ // CPUs, GB of memory, and dollars an hour in Oregon for when AWS will not tell us
  { type: "m7i-flex.large", cpus: 2, memory: 8, usd: 0.0958, note: "One agent at a time" },
  { type: "m7i.xlarge", cpus: 4, memory: 16, usd: 0.2016, note: "Everyday work" },
  { type: "m7i.2xlarge", cpus: 8, memory: 32, usd: 0.4032, note: "Several agents, bigger builds" },
  { type: "m7i.4xlarge", cpus: 16, memory: 64, usd: 0.8064, note: "Heavy work" },
];
const QUOTA = "L-1216C47A"; // CPUs of ordinary machines running at once
const UBUNTU = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id";
export const KEEP = Symbol("keep"); // for deployStack: leave this value as it is
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function profiles() {
  const { configFile, credentialsFile } = await loadSharedConfigFiles({ ignoreCache: true });
  return [...new Set([...Object.keys(configFile), ...Object.keys(credentialsFile)])].filter((p) => !p.includes(".")).sort();
}

export async function saveProfile(name, keys) {
  const path = process.env.AWS_SHARED_CREDENTIALS_FILE || join(homedir(), ".aws", "credentials");
  const text = await readFile(path, "utf8").catch(() => "");
  if (text.includes(`[${name}]`)) throw new Error(`This computer already has an AWS profile called "${name}". Choose it from the list, or remove it first.`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const token = keys.sessionToken ? `aws_session_token = ${keys.sessionToken}\n` : "";
  await appendFile(path, `${text && !text.endsWith("\n") ? "\n" : ""}\n[${name}]\naws_access_key_id = ${keys.accessKeyId}\naws_secret_access_key = ${keys.secretAccessKey}\n${token}`, { mode: 0o600 });
}

/** AWS's words, turned into what to do about it. */
export function explain(e) {
  const name = e.name || "", text = e.message || String(e);
  if (/ExpiredToken|TokenProviderError|SSOTokenProvider/i.test(name + text)) return "That AWS login has expired. Sign in again, then retry.";
  if (/CredentialsProviderError/.test(name)) return "No usable AWS login was found there. Sign in with the AWS CLI, or paste keys.";
  if (/InvalidClientTokenId|SignatureDoesNotMatch|AuthFailure|UnrecognizedClient/.test(name)) return "AWS did not accept those keys. Check both were copied whole.";
  if (/VcpuLimitExceeded|vCPU capacity than your current/i.test(name + text)) return "This AWS account may not run that many CPUs yet. Ask AWS for a higher limit under Service Quotas, or choose a smaller size.";
  if (/not eligible for Free Tier|free.?tier/i.test(text)) return "This AWS account is on the free plan, which does not allow this size. Choose the smallest size, or upgrade the account's plan in AWS Billing.";
  if (/VolumeModificationRateExceeded|IncorrectModificationState/.test(name + text)) return "AWS will not change this disk again yet. Try again later.";
  if (/InsufficientInstanceCapacity/.test(name + text)) return "AWS has none of that size free right now. Try again in a few minutes, or choose another size.";
  if (/UnauthorizedOperation|AccessDenied|not authorized/i.test(name + text)) {
    const what = /perform:? ([\w-]+:\w+)/.exec(text)?.[1];
    return `This AWS login is not allowed to do that${what ? ` (${what})` : ""}. Use an administrator login for setup.`;
  }
  return text.slice(0, 400);
}

// AWS hands commands to plain sh, so bash is named here. Base64 has no quotes to trip over.
export const wrap = (packed) => `bash -c 'set -o pipefail; f=$(mktemp); trap "rm -f $f" EXIT; echo ${packed} | base64 -d | gunzip > "$f" && bash "$f"'`;

export class Cloud {
  /** login is {profile} or {keys}, or empty for whatever the AWS CLI would use. */
  constructor(login, region) {
    const credentials = login?.keys || fromNodeProviderChain(login?.profile ? { profile: login.profile } : {});
    const opts = { region, credentials };
    this.region = region;
    this.cf = new CF.CloudFormationClient(opts);
    this.ec2 = new EC2.EC2Client(opts);
    this.ssm = new SSM.SSMClient(opts);
    this.sts = new STS.STSClient(opts);
    this.quotas = new SQ.ServiceQuotasClient(opts);
    this.pricing = new Pricing.PricingClient({ ...opts, region: "us-east-1" });
    this.free = new FreeTier.FreeTierClient({ ...opts, region: "us-east-1" });
  }

  async identity() {
    const me = await this.sts.send(new STS.GetCallerIdentityCommand({}));
    return { account: me.Account, name: me.Arn.split("/").pop().split(":").pop(), root: me.Arn.endsWith(":root") };
  }

  /** Can this login create things here? Asks AWS to rehearse, which creates nothing. */
  async mayCreate() {
    try { await this.ec2.send(new EC2.CreateVpcCommand({ CidrBlock: "10.80.0.0/24", DryRun: true })); } catch (e) {
      if (e.name !== "DryRunOperation") throw e;
    }
  }

  async price(type) {
    const is = (Field, Value) => ({ Type: "TERM_MATCH", Field, Value });
    const r = await this.pricing.send(new Pricing.GetProductsCommand({
      ServiceCode: "AmazonEC2", MaxResults: 5,
      Filters: [is("instanceType", type), is("regionCode", this.region), is("operatingSystem", "Linux"), is("tenancy", "Shared"), is("preInstalledSw", "NA"), is("capacitystatus", "Used")],
    }));
    for (const text of r.PriceList) {
      const offer = Object.values(JSON.parse(text).terms?.OnDemand || {})[0];
      const usd = Number(Object.values(offer?.priceDimensions || {})[0]?.pricePerUnit?.USD);
      if (usd > 0) return usd;
    }
    return null;
  }

  /** Each size with its price here, and why it cannot be used if so. A check that fails says nothing. */
  async sizes() {
    const quiet = (p) => p.catch(() => null);
    const [offered, quota, running, plan, ...prices] = await Promise.all([
      this.ec2.send(new EC2.DescribeInstanceTypeOfferingsCommand({
        LocationType: "availability-zone", Filters: [{ Name: "instance-type", Values: SIZES.map((s) => s.type) }],
      })),
      quiet(this.quotas.send(new SQ.GetServiceQuotaCommand({ ServiceCode: "ec2", QuotaCode: QUOTA }))),
      quiet(this.cpusInUse()),
      quiet(this.free.send(new FreeTier.GetAccountPlanStateCommand({}))),
      ...SIZES.map((s) => quiet(this.price(s.type))),
    ]);
    const limit = quota?.Quota?.Value;
    return SIZES.map((s, i) => {
      const zones = offered.InstanceTypeOfferings.filter((o) => o.InstanceType === s.type).map((o) => o.Location).sort();
      let problem = null;
      if (!zones.length) problem = "Not offered in this region";
      else if (plan?.accountPlanType === "FREE" && s.type !== "m7i-flex.large") problem = "Needs a paid AWS plan";
      else if (limit != null && limit - (running ?? 0) < s.cpus) problem = `Account limit is ${limit} CPUs${running ? `, ${running} in use` : ""}`;
      return { ...s, usd: prices[i] ?? s.usd, exact: prices[i] != null, zones, problem };
    });
  }

  async cpusInUse() {
    const r = await this.ec2.send(new EC2.DescribeInstancesCommand({ Filters: [{ Name: "instance-state-name", Values: ["pending", "running"] }], MaxResults: 1000 }));
    return r.Reservations.flatMap((x) => x.Instances).filter((i) => /^[acdhimrtz]/.test(i.InstanceType) && !i.InstanceLifecycle)
      .reduce((n, i) => n + (i.CpuOptions?.CoreCount || 0) * (i.CpuOptions?.ThreadsPerCore || 0), 0);
  }

  async stack(name) {
    try {
      const s = (await this.cf.send(new CF.DescribeStacksCommand({ StackName: name }))).Stacks[0];
      return { id: s.StackId, status: s.StackStatus, out: Object.fromEntries((s.Outputs || []).map((o) => [o.OutputKey, o.OutputValue])) };
    } catch (e) {
      if (/does not exist/.test(e.message)) return null;
      throw e;
    }
  }

  async createStack(name, { size, zone, disk, idle, email, budget }) {
    const image = (await this.ssm.send(new SSM.GetParameterCommand({ Name: UBUNTU }))).Parameter.Value;
    const params = { ImageId: image, InstanceType: size, Zone: zone, DataDiskGiB: disk, IdleMinutes: idle, AlertEmail: email || "", MonthlyBudget: budget || 100 };
    await this.cf.send(new CF.CreateStackCommand({
      StackName: name, TemplateBody: JSON.stringify(template()), Capabilities: ["CAPABILITY_IAM"], OnFailure: "DELETE", TimeoutInMinutes: 30,
      Parameters: Object.entries(params).map(([k, v]) => ({ ParameterKey: k, ParameterValue: String(v) })),
      Tags: [{ Key: "CreatedBy", Value: "meinstack" }],
    }));
  }

  /** Makes a stack, or brings the one there up to date, and returns its outputs. */
  async deployStack(name, body, params) {
    let old = await this.stack(name);
    for (; /IN_PROGRESS$/.test(old?.status); old = await this.stack(name)) await sleep(4000); // from a run that was cut off
    const ask = { StackName: name, TemplateBody: JSON.stringify(body), Capabilities: ["CAPABILITY_IAM"], Tags: [{ Key: "CreatedBy", Value: "meinstack" }],
      Parameters: Object.entries(params).map(([k, v]) => (v === KEEP ? { ParameterKey: k, UsePreviousValue: true } : { ParameterKey: k, ParameterValue: String(v) })) };
    try {
      await this.cf.send(old ? new CF.UpdateStackCommand(ask) : new CF.CreateStackCommand({ ...ask, OnFailure: "DELETE", TimeoutInMinutes: 15 }));
    } catch (e) {
      if (old && /No updates are to be performed/.test(e.message)) return old.out;
      throw e;
    }
    return (await this.waitStack(name, old ? "UPDATE_COMPLETE" : "CREATE_COMPLETE")).out;
  }
  /** AWS's own name for one part of a stack. */
  async partOf(name, part) {
    return (await this.cf.send(new CF.DescribeStackResourceCommand({ StackName: name, LogicalResourceId: part }))).StackResourceDetail.PhysicalResourceId;
  }

  /** Waits for a stack to finish. On failure, says which part failed first and why. */
  async waitStack(name, wanted, say = () => {}) {
    const id = (await this.stack(name))?.id || name; // a deleted stack can only be looked up by ID
    for (;;) {
      const s = await this.stack(id);
      if (!s || s.status === "DELETE_COMPLETE") {
        if (wanted === "DELETE_COMPLETE") return null;
        throw new Error(await this.stackProblem(id));
      }
      if (s.status === wanted) return s;
      if (/FAILED$|ROLLBACK_COMPLETE$/.test(s.status)) throw new Error(await this.stackProblem(id));
      const { StackResources: parts } = await this.cf.send(new CF.DescribeStackResourcesCommand({ StackName: id }));
      say(parts.filter((p) => p.ResourceStatus === wanted).length, Object.keys(template().Resources).length);
      await sleep(5000);
    }
  }

  async stackProblem(id) {
    const { StackEvents: events } = await this.cf.send(new CF.DescribeStackEventsCommand({ StackName: id }));
    const first = events.reverse().find((e) => /FAILED$/.test(e.ResourceStatus) && !/cancelled/i.test(e.ResourceStatusReason || ""));
    return explain(new Error(first?.ResourceStatusReason || "AWS could not create everything, and did not say why."));
  }

  async deleteStack(name) { await this.cf.send(new CF.DeleteStackCommand({ StackName: name })); }

  putSecret(stack, name, value) {
    return this.ssm.send(new SSM.PutParameterCommand({ Name: `${secretPath(stack)}/${name}`, Value: value, Type: "SecureString", Overwrite: true }));
  }
  async dropSecrets(stack) {
    await this.ssm.send(new SSM.DeleteParametersCommand({ Names: ["tailscale", "agents", "claude-code"].map((n) => `${secretPath(stack)}/${n}`) }));
  }

  async machine(id) {
    const i = (await this.ec2.send(new EC2.DescribeInstancesCommand({ InstanceIds: [id] }))).Reservations[0].Instances[0];
    return { state: i.State.Name, type: i.InstanceType };
  }
  start(id) { return this.ec2.send(new EC2.StartInstancesCommand({ InstanceIds: [id] })); }
  stop(id) { return this.ec2.send(new EC2.StopInstancesCommand({ InstanceIds: [id] })); }
  stopWhenIdle(id) {
    const Value = new Date().toISOString().slice(0, 19) + "Z";
    return this.ec2.send(new EC2.CreateTagsCommand({ Resources: [id], Tags: [{ Key: "StopRequested", Value }] }));
  }
  async waitMachine(id, state, seconds = 300) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(4000)) if ((await this.machine(id)).state === state) return;
    throw new Error(`The machine is still not ${state}. Look at it in the AWS console.`);
  }

  async volume(id) {
    const { Volumes: [v] } = await this.ec2.send(new EC2.DescribeVolumesCommand({ VolumeIds: [id] }));
    const changes = await this.ec2.send(new EC2.DescribeVolumesModificationsCommand({ VolumeIds: [id] })).catch((e) => {
      if (e.name === "InvalidVolumeModification.NotFound") return {}; // never changed
      throw e;
    });
    return { size: v.Size, changing: (changes.VolumesModifications || []).some((c) => ["modifying", "optimizing"].includes(c.ModificationState)) };
  }
  growVolume(VolumeId, Size) { return this.ec2.send(new EC2.ModifyVolumeCommand({ VolumeId, Size })); }
  async snapshots(volume) {
    return (await this.ec2.send(new EC2.DescribeSnapshotsCommand({ OwnerIds: ["self"], Filters: [{ Name: "volume-id", Values: [volume] }] }))).Snapshots;
  }
  deleteSnapshot(SnapshotId) { return this.ec2.send(new EC2.DeleteSnapshotCommand({ SnapshotId })); }

  /** Waits until AWS's own agent on the machine takes commands. */
  async waitReachable(id, seconds = 420) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(5000)) {
      const r = await this.ssm.send(new SSM.DescribeInstanceInformationCommand({ Filters: [{ Key: "InstanceIds", Values: [id] }] }));
      if (r.InstanceInformationList[0]?.PingStatus === "Online") return;
    }
    throw new Error("The machine started but does not answer AWS. Run the setup again to carry on from here.");
  }

  /** Runs a script as root on the machine and returns what it printed. */
  async run(id, title, script, seconds = 600, every = 2500) {
    const packed = gzipSync(script).toString("base64");
    const { Command } = await this.ssm.send(new SSM.SendCommandCommand({
      InstanceIds: [id], DocumentName: "AWS-RunShellScript", Comment: `MeinStack: ${title}`.slice(0, 100), TimeoutSeconds: 60,
      Parameters: { commands: [wrap(packed)], executionTimeout: [String(seconds)] },
    }));
    for (const end = Date.now() + (seconds + 90) * 1000; Date.now() < end;) {
      await sleep(every);
      const r = await this.ssm.send(new SSM.GetCommandInvocationCommand({ CommandId: Command.CommandId, InstanceId: id })).catch((e) => {
        if (e.name === "InvocationDoesNotExist") return { Status: "Pending" };
        throw e;
      });
      if (["Pending", "InProgress", "Delayed"].includes(r.Status)) continue;
      if (r.Status === "Success") return r.StandardOutputContent;
      throw new Error((r.StandardErrorContent || r.StandardOutputContent || r.StatusDetails).trim().split("\n").slice(-6).join("\n"));
    }
    throw new Error("That step took too long. Run the setup again to carry on from here.");
  }
}
