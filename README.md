# MeinStack

Your own AWS workstation for coding agents. It runs [T3 Code](https://t3.codes) with the agents you choose, you reach it over Tailscale, and it turns itself off when nothing is running.

**[Guide and diagram](https://seamoss.github.io/meinstack-installer/)**

**Early days:** it has been through one full install on a real AWS account.

## Set it up

You need Node 20 or newer, an AWS account with an administrator login, and a Tailscale account.

```bash
npx github:seamoss/meinstack-installer
```

A setup page opens in your browser. It asks for AWS, your agents and a size, then you hold the button to launch. While it builds, it shows you a button for each thing only you can do: add the machine to Tailscale, and sign your agents in. At the end you get a link that opens T3.

If it stops halfway, press **Try again**, or run it again: it carries on from where it was.

## Choose your agents

| Agent | Your plan | API key |
|---|---|---|
| Claude Code | Sign in with Claude | Anthropic key |
| Codex | Sign in with ChatGPT | OpenAI key |
| Mistral Vibe | Sign in with Mistral | Mistral key |
| OpenCode with Bedrock | | No key: the machine gets its own AWS role, and AWS bills you per use |
| OpenCode with OpenRouter | | OpenRouter key |

Everything is optional, and you can skip a sign-in and do it later in T3. GitHub works the same way: sign in, or give it a token.

## After that

Install the commands once with `npm install -g github:seamoss/meinstack-installer`.

| Command | What it does |
|---|---|
| `meinstack status` | Is it on? |
| `meinstack start` | Turn it on |
| `meinstack stop` | Turn it off once nothing is running (`--now` for at once) |
| `meinstack pair` | A new link for another device |
| `meinstack phone` | Make the phone page, or give it a new password |
| `meinstack grow` | How full the disk is, or `meinstack grow 200` to make it 200 GB. It can never shrink |
| `meinstack update` | Bring the workstation's own scripts and the phone page up to date |
| `meinstack uninstall` | Remove it all from AWS. Keeps a last snapshot of your disk unless you add `--delete-data` |

`meinstack status` says when a [new version](https://github.com/seamoss/meinstack-installer/releases) is out and how to get it. To know that, it asks GitHub for the latest release and sends nothing about you or your machine. Nothing updates MeinStack by itself.

## Turn it on from your phone

Choose **Phone page** during setup, or run `meinstack phone` later. Scan the code it shows and your phone is signed in. The page starts the machine, says what it is doing, keeps it on for a few hours, and turns it off.

It is a small function in your AWS account with a public web address and a password the installer makes. It can only see, start and stop this machine: it cannot run anything on it, open T3, or change when it turns itself off. Opening T3 still needs Tailscale on the phone. Use normally stays within AWS's free allowance. `meinstack phone` makes a new password and signs every device out.

## What it costs

You pay AWS directly: the hourly price shown on the page while it is on, plus about $0.08 per GB a month for its disks, also while it is off. The spending alert only sends email; it does not stop anything.

## Where your keys go

- **AWS:** stay on your computer. If you paste keys, you can save them as the AWS profile `meinstack`.
- **Tailscale:** you add the machine in your browser, so there is no key. If you would rather not press anything during launch, you can give a Tailscale API token instead. It is used from your computer and never saved.
- **Plan sign-ins:** each agent's own sign-in, run on the machine. Your password never passes through the setup page.
- **Agent keys and GitHub tokens:** sent encrypted through Parameter Store in your AWS account, which the machine empties once it has read them. Keys and sign-ins then sit in files on the machine, and **any agent there can read them**. Give GitHub a token for only the repos you want agents to reach.

The setup page is served by your own computer, only to your own computer, and only to the tab it opened.

## What gets made

One CloudFormation stack called `meinstack` (and `meinstack-phone` if you want the phone page): a network that accepts no connections, one Ubuntu machine, a data disk with daily backups kept for 7 days, a role that can only call Bedrock models, and an optional budget email. Tailscale needs MagicDNS and HTTPS certificates on; setup shows you where to press if they are off.

A machine added in the browser has to sign in to Tailscale again after a while (usually 180 days). `meinstack status` shows the date. To stop that, choose **Disable key expiry** for it in Tailscale's machine list.

HTTPS certificates put the machine's Tailscale name (like `meinstack.tail1234.ts.net`) in a public log, as with any certificate. Nobody outside your network can connect to it.

## Working on it

`src/` runs on the owner's computer, `host/` on the machine, `ui/` is the setup page, `phone/` the phone page, `docs/` the website (plain HTML, served by GitHub Pages from `main`).

```bash
npm install && npm test
```

- The idle guard (`host/agent_guard.py`) must treat anything it cannot read as busy.
- Never log or print a key, and never put one in a script sent to the machine: Run Command keeps a history.
- Every setup step must be safe to repeat.
- Pin downloads by checksum. `workstation_update.py` keeps the agents, T3, Docker and Tailscale current afterwards.

### Releases

Merging to `main` tells nobody. To release, raise `version` in `package.json` (and the lock file), merge, then run `gh release create v0.2.0 --notes "..."` with that number. The first line of the notes is what `meinstack status` shows, so make it one plain sentence.

`meinstack update` replaces the files in `/usr/local/lib/meinstack`, runs `install-guard.sh` again and updates the phone page's stack. It does not run `install-tools.sh`, `start-t3.sh` or `bedrock.sh` again, and it never changes the machine's own stack, because those can interrupt work or replace the machine. If a release needs one of them, say so in its notes.

## Licence

[MIT](LICENSE). The fonts in `ui/fonts` have their own licence, the SIL Open Font License, included beside them.
