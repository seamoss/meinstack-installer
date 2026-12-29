// The one CloudFormation stack: a private machine, its disks, daily backups and an optional budget email.
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../host/${f}`, import.meta.url), "utf8");
const ref = (Ref) => ({ Ref });
const att = (id, name) => ({ "Fn::GetAtt": [id, name] });
const sub = (s) => ({ "Fn::Sub": s });
const named = (suffix = "") => [{ Key: "Name", Value: sub("${AWS::StackName}" + suffix) }];
const service = (name) => ({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: `${name}.amazonaws.com` } }],
});

export const secretPath = (stack) => `/meinstack/${stack}`;

export function template() {
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "MeinStack: a workstation for coding agents, reached only over Tailscale",
    Parameters: {
      // A plain value, not a lookup: a lookup would replace the machine whenever Ubuntu releases an image.
      ImageId: { Type: "AWS::EC2::Image::Id" },
      InstanceType: { Type: "String" },
      Zone: { Type: "AWS::EC2::AvailabilityZone::Name" },
      DataDiskGiB: { Type: "Number", MinValue: 30, MaxValue: 1000 },
      IdleMinutes: { Type: "String", AllowedPattern: "off|[0-9]+" },
      AlertEmail: { Type: "String", Default: "" },
      MonthlyBudget: { Type: "Number", Default: 100, MinValue: 1 },
    },
    Conditions: { HasEmail: { "Fn::Not": [{ "Fn::Equals": [ref("AlertEmail"), ""] }] } },
    Resources: {
      Vpc: { Type: "AWS::EC2::VPC", Properties: { CidrBlock: "10.80.0.0/24", EnableDnsSupport: true, EnableDnsHostnames: true, Tags: named() } },
      Gateway: { Type: "AWS::EC2::InternetGateway", Properties: { Tags: named() } },
      GatewayAttachment: { Type: "AWS::EC2::VPCGatewayAttachment", Properties: { VpcId: ref("Vpc"), InternetGatewayId: ref("Gateway") } },
      Subnet: { Type: "AWS::EC2::Subnet", Properties: { VpcId: ref("Vpc"), AvailabilityZone: ref("Zone"), CidrBlock: "10.80.0.0/26", Tags: named() } },
      Routes: { Type: "AWS::EC2::RouteTable", Properties: { VpcId: ref("Vpc"), Tags: named() } },
      InternetRoute: {
        Type: "AWS::EC2::Route", DependsOn: "GatewayAttachment",
        Properties: { RouteTableId: ref("Routes"), DestinationCidrBlock: "0.0.0.0/0", GatewayId: ref("Gateway") },
      },
      SubnetRoutes: { Type: "AWS::EC2::SubnetRouteTableAssociation", Properties: { SubnetId: ref("Subnet"), RouteTableId: ref("Routes") } },
      Firewall: {
        // No way in, on purpose: Tailscale and AWS's own agent both connect outwards.
        Type: "AWS::EC2::SecurityGroup",
        Properties: {
          GroupDescription: "Agent workstation: nothing in, everything out", VpcId: ref("Vpc"), Tags: named(),
          SecurityGroupEgress: [{ IpProtocol: "-1", CidrIp: "0.0.0.0/0" }],
        },
      },
      HostRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          AssumeRolePolicyDocument: service("ec2"),
          ManagedPolicyArns: [sub("arn:${AWS::Partition}:iam::aws:policy/AmazonSSMManagedInstanceCore")],
          Policies: [{
            PolicyName: "setup-secrets",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [{
                Effect: "Allow", Action: ["ssm:GetParameter", "ssm:DeleteParameter"],
                Resource: sub("arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter/meinstack/${AWS::StackName}/*"),
              }],
            },
          }],
        },
      },
      BedrockRole: {
        // Calls models and nothing else. Agents get its one-hour keys only if the owner turns Bedrock on (host/bedrock.sh).
        Type: "AWS::IAM::Role",
        Properties: {
          AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal: { AWS: att("HostRole", "Arn") } }] },
          Policies: [{
            PolicyName: "call-models",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                { Effect: "Allow", Action: ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
                  Resource: ["arn:aws:bedrock:*::foundation-model/*", "arn:aws:bedrock:::foundation-model/*", sub("arn:aws:bedrock:${AWS::Region}:${AWS::AccountId}:inference-profile/*")] },
                { Effect: "Allow", Action: "bedrock-mantle:CreateInference", Resource: sub("arn:aws:bedrock-mantle:${AWS::Region}:${AWS::AccountId}:project/default") },
              ],
            },
          }],
        },
      },
      HostMayUseBedrockRole: {
        Type: "AWS::IAM::Policy",
        Properties: { PolicyName: "use-bedrock-role", Roles: [ref("HostRole")], PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Resource: att("BedrockRole", "Arn") }] } },
      },
      HostProfile: { Type: "AWS::IAM::InstanceProfile", Properties: { Roles: [ref("HostRole")] } },
      DataDisk: {
        // Projects, T3's history and logins. Deleting the stack keeps a last copy as a snapshot.
        Type: "AWS::EC2::Volume", DeletionPolicy: "Snapshot", UpdateReplacePolicy: "Snapshot",
        Properties: {
          AvailabilityZone: ref("Zone"), VolumeType: "gp3", Size: ref("DataDiskGiB"), Encrypted: true,
          Tags: [...named("-data"), { Key: "MeinStackBackup", Value: ref("AWS::StackName") }],
        },
      },
      Host: {
        Type: "AWS::EC2::Instance", DependsOn: ["InternetRoute", "SubnetRoutes"],
        Properties: {
          ImageId: ref("ImageId"), InstanceType: ref("InstanceType"), IamInstanceProfile: ref("HostProfile"),
          NetworkInterfaces: [{ DeviceIndex: "0", SubnetId: ref("Subnet"), GroupSet: [ref("Firewall")], AssociatePublicIpAddress: true }],
          InstanceInitiatedShutdownBehavior: "stop", // the idle guard powers off; that must never delete the machine
          MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1, InstanceMetadataTags: "enabled" }, // the guard reads tags here
          BlockDeviceMappings: [{ DeviceName: "/dev/sda1", Ebs: { VolumeType: "gp3", VolumeSize: 40, Encrypted: true } }],
          UserData: { "Fn::Base64": { "Fn::Join": ["", ['#!/bin/bash\nDATA_VOLUME_ID="', ref("DataDisk"), '"\n', read("bootstrap.sh")]] } },
          Tags: [...named(), { Key: "IdleStop", Value: ref("IdleMinutes") }],
        },
      },
      DataDiskAttachment: { Type: "AWS::EC2::VolumeAttachment", Properties: { Device: "/dev/sdf", VolumeId: ref("DataDisk"), InstanceId: ref("Host") } },
      BackupRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          AssumeRolePolicyDocument: service("dlm"),
          ManagedPolicyArns: [sub("arn:${AWS::Partition}:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole")],
        },
      },
      Backups: {
        Type: "AWS::DLM::LifecyclePolicy",
        Properties: {
          Description: "MeinStack daily backups", State: "ENABLED", ExecutionRoleArn: att("BackupRole", "Arn"),
          PolicyDetails: {
            ResourceTypes: ["VOLUME"], TargetTags: [{ Key: "MeinStackBackup", Value: ref("AWS::StackName") }],
            Schedules: [{ Name: "daily", CopyTags: true, CreateRule: { Interval: 24, IntervalUnit: "HOURS", Times: ["10:00"] }, RetainRule: { Count: 7 } }],
          },
        },
      },
      Budget: {
        Type: "AWS::Budgets::Budget", Condition: "HasEmail",
        Properties: {
          Budget: { BudgetType: "COST", TimeUnit: "MONTHLY", BudgetLimit: { Amount: ref("MonthlyBudget"), Unit: "USD" } },
          NotificationsWithSubscribers: [60, 100].map((Threshold) => ({
            Notification: { NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", Threshold, ThresholdType: "PERCENTAGE" },
            Subscribers: [{ SubscriptionType: "EMAIL", Address: ref("AlertEmail") }],
          })),
        },
      },
    },
    Outputs: { BedrockRole: { Value: att("BedrockRole", "Arn") }, InstanceId: { Value: ref("Host") }, DataVolumeId: { Value: ref("DataDisk") } },
  };
}
