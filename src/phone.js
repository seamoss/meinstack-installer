// The phone page: its own small stack, so adding, changing or removing it can never touch the machine.
import { createHash, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import QRCode from "qrcode";
import { secretPath } from "./template.js";
import { KEEP } from "./aws.js";

const file = (f) => readFileSync(new URL(`../${f}`, import.meta.url));
const ref = (Ref) => ({ Ref });
const sub = (s) => ({ "Fn::Sub": s });
const LETTERS = "abcdefghijkmnpqrstuvwxyz23456789"; // 32, none that look alike
export const stackName = (name) => `${name}-phone`;

export const newPassword = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => LETTERS[randomInt(32)]).join("")).join("-");
export const passwordHash = (p) => createHash("sha256").update(p.replaceAll("-", "")).digest("hex"); // the same as hash() in phone/index.cjs

export const code = () => file("phone/index.cjs").toString()
  .replace("@@PAGE@@", () => gzipSync(file("phone/page.html"), { level: 9 }).toString("base64"))
  .replace("@@FONT@@", () => file("ui/fonts/chakra-petch-latin-600-normal.woff2").toString("base64"));

export function phoneTemplate() {
  const machine = sub("arn:${AWS::Partition}:ec2:${AWS::Region}:${AWS::AccountId}:instance/${InstanceId}");
  const report = sub("arn:${AWS::Partition}:ssm:${AWS::Region}:${AWS::AccountId}:parameter${ReportName}");
  const url = (Action, only) => ({ Type: "AWS::Lambda::Permission", Properties: { Action, FunctionName: ref("Page"), Principal: "*", ...only } });
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: "MeinStack: a page for starting and stopping the workstation from a phone",
    Parameters: {
      InstanceId: { Type: "AWS::EC2::Instance::Id" }, HostRole: { Type: "String" }, Host: { Type: "String" }, ReportName: { Type: "String" },
      PasswordHash: { Type: "String", NoEcho: true },
    },
    Resources: {
      Report: { Type: "AWS::SSM::Parameter", Properties: { Name: ref("ReportName"), Type: "String", Value: "{}", Description: "What the workstation is doing, from the workstation" } },
      HostMayReport: {
        Type: "AWS::IAM::Policy",
        Properties: { PolicyName: "phone-report", Roles: [ref("HostRole")], PolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "ssm:PutParameter", Resource: report }] } },
      },
      Log: { Type: "AWS::Logs::LogGroup", DeletionPolicy: "Delete", UpdateReplacePolicy: "Delete", Properties: { RetentionInDays: 14 } },
      PageRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "lambda.amazonaws.com" } }] },
          Policies: [{
            PolicyName: "one-machine",
            PolicyDocument: {
              Version: "2012-10-17",
              Statement: [
                { Effect: "Allow", Action: "ec2:DescribeInstances", Resource: "*" }, // AWS cannot limit this one to a machine
                { Effect: "Allow", Action: ["ec2:StartInstances", "ec2:StopInstances"], Resource: machine },
                { Effect: "Allow", Action: "ec2:CreateTags", Resource: machine, Condition: { "ForAllValues:StringEquals": { "aws:TagKeys": ["KeepWarmUntil", "StopRequested"] }, Null: { "aws:TagKeys": "false" } } },
                { Effect: "Allow", Action: "ssm:GetParameter", Resource: report },
                { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: { "Fn::GetAtt": ["Log", "Arn"] } },
              ],
            },
          }],
        },
      },
      Page: {
        Type: "AWS::Lambda::Function",
        Properties: {
          Runtime: "nodejs24.x", Handler: "index.handler", Role: { "Fn::GetAtt": ["PageRole", "Arn"] }, MemorySize: 512, Timeout: 15, LoggingConfig: { LogGroup: ref("Log") },
          Environment: { Variables: { INSTANCE: ref("InstanceId"), HOST: ref("Host"), REPORT: ref("ReportName"), PASSWORD_HASH: ref("PasswordHash") } },
          Code: { ZipFile: code() },
        },
      },
      Address: { Type: "AWS::Lambda::Url", Properties: { AuthType: "NONE", TargetFunctionArn: { "Fn::GetAtt": ["Page", "Arn"] } } }, // public: the page asks for the password
      MayOpen: url("lambda:InvokeFunctionUrl", { FunctionUrlAuthType: "NONE" }),
      MayRun: url("lambda:InvokeFunction", { InvokedViaFunctionUrl: true }), // AWS asks for both; this one counts only through the address
    },
    Outputs: { Url: { Value: { "Fn::GetAtt": ["Address", "FunctionUrl"] } } },
  };
}

/** hash is the new password's, or KEEP for the one the page has. */
async function deploy(cloud, box, hash) {
  const ReportName = `${secretPath(box.name)}/status`;
  const { Url } = await cloud.deployStack(stackName(box.name), phoneTemplate(), {
    InstanceId: box.instance, Host: box.host, HostRole: await cloud.partOf(box.name, "HostRole"), ReportName, PasswordHash: hash,
  });
  const script = file("host/phone-report.sh").toString();
  await cloud.run(box.instance, "phone page reports", `export REGION='${box.region}' REPORT='${ReportName}' PROGRAM='${file("host/phone_report.py").toString("base64")}'\n${script}`, 120);
  return Url.replace(/\/$/, "");
}

/** Brings the page up to date without signing anyone out. False if there is no page. */
export async function refreshPhone(cloud, box, before = () => {}) {
  if (!(await cloud.stack(stackName(box.name)))) return false;
  before();
  await deploy(cloud, box, KEEP);
  return true;
}

/** Makes the page, or gives the one there a new password, which signs every device out. */
export async function phone(cloud, box) {
  const password = newPassword(), url = await deploy(cloud, box, passwordHash(password));
  return { url, password, qr: await QRCode.toString(`${url}/#${password}`, { type: "svg", margin: 1, color: { dark: "#040608", light: "#e9f2f6" } }) };
}
