#!/bin/bash
# Runs as root on the workstation. Installs rootless Docker, Node, Claude Code, Codex, GitHub CLI and
# T3 Code at pinned versions, checked by checksum. Safe to run again. workstation_update.py keeps
# Docker, Claude Code, Codex, OpenCode, GitHub CLI and T3 current afterwards, so a newer version is kept.
# WITH_OPENCODE=1 and WITH_MISTRAL=1 add those two.
set -euo pipefail
DOCKER=5:29.10.2-1~ubuntu.24.04~noble
NODE=24.24.0
NODE_SHA=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
CLAUDE=2.1.358
CODEX=0.180.0
PNPM=12.31.0
OPENCODE=2.6.7
OPENCODE_SHA512=4pfpm0qmYurFPWJe30ev/hw6BTub0mgdLkBgqukTsQxwOh/DIF0erJsB0mSbT6VSMJS8i/ZyHlMOQVAvSfbvRA==
VIBE=3.2.8  # Mistral's agent, put where T3 keeps it
VIBE_SHA=4a07c2ac9741ba27055e121c6d52bc4786944f114f3b75e4092f856d36b8283e
GH=2.108.0
GH_SHA=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
T3=0.1.18
T3_SHA=f0e117ca1fd9319a6161db432f99db7f51ef26d59e1efdb5dd3001eab97f75b2
T3_COMMIT=54edf6af83e72fefa86c2977afdd762b9075101c  # the release's own install script; the one on t3.codes changes without notice
T3_INSTALLER_SHA=6d83a298f6ec0c3f8fc7e41b4f0d2a2599af5c084d369b500d5dc98706ca057b

export DEBIAN_FRONTEND=noninteractive HOME=/root
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT; chmod 755 "$W"
as_agent() {
  (cd /home/agent && runuser -u agent -- env -i HOME=/home/agent USER=agent LOGNAME=agent SHELL=/bin/bash LANG=C.UTF-8 \
    XDG_RUNTIME_DIR=/run/user/2000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/2000/bus \
    PATH=/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin "$@")
}
at_least() { [ -n "$1" ] && [ "$(printf '%s\n' "$1" "$2" | sort -V | head -1)" = "$2" ]; }  # installed, pinned

install_node_tools() {
  if [ "$(/opt/node/bin/node --version 2>/dev/null)" != "v$NODE" ]; then
    curl -fsSL "https://nodejs.org/dist/v$NODE/node-v$NODE-linux-x64.tar.xz" -o "$W/node.tar.xz"
    echo "$NODE_SHA  $W/node.tar.xz" | sha256sum -c -
    rm -rf /opt/node; mkdir -p /opt/node
    tar -xJf "$W/node.tar.xz" -C /opt/node --strip-components=1 --no-same-owner
  fi
  mkdir -p /opt/node/etc; echo "prefix=/usr/local" > /opt/node/etc/npmrc
  ln -sfn /opt/node/bin/node /usr/local/bin/node
  ln -sfn /opt/node/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
  ln -sfn /opt/node/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
  # Root-owned, so an agent cannot replace them.
  set -- "pnpm@$PNPM"
  at_least "$(claude --version 2>/dev/null | cut -d' ' -f1)" "$CLAUDE" || set -- "$@" "@anthropic-ai/claude-code@$CLAUDE"
  at_least "$(codex --version 2>/dev/null | cut -d' ' -f2)" "$CODEX" || set -- "$@" "@openai/codex@$CODEX"
  HOME=$W PATH=/usr/local/bin:$PATH npm install -g --no-fund --no-audit "$@"
}

install_gh() {
  at_least "$(/usr/local/bin/gh --version 2>/dev/null | awk 'NR==1{print $3}')" "$GH" && return
  curl -fsSL "https://github.com/cli/cli/releases/download/v$GH/gh_${GH}_linux_amd64.tar.gz" -o "$W/gh.tgz"
  echo "$GH_SHA  $W/gh.tgz" | sha256sum -c -
  tar -xzf "$W/gh.tgz" -C "$W" --no-same-owner "gh_${GH}_linux_amd64/bin/gh"
  install -m 755 "$W/gh_${GH}_linux_amd64/bin/gh" /usr/local/bin/gh
}

install_opencode() {
  [ "${WITH_OPENCODE:-}" = 1 ] || return 0
  at_least "$(opencode --version 2>/dev/null | sed 's/^opencode v//')" "$OPENCODE" && return
  curl -fsSL "https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-$OPENCODE.tgz" -o "$W/oc.tgz"
  [ "$(openssl dgst -sha512 -binary "$W/oc.tgz" | base64 -w0)" = "$OPENCODE_SHA512" ] || { echo "OpenCode's download does not match its checksum" >&2; return 1; }
  mkdir -p "$W/oc"; tar -xzf "$W/oc.tgz" -C "$W/oc" --no-same-owner package/bin/opencode
  install -m 755 "$W/oc/package/bin/opencode" /usr/local/bin/opencode
}

install_vibe() {
  [ "${WITH_MISTRAL:-}" = 1 ] || return 0
  local to=/home/agent/.t3/tools/mistral-vibe/$VIBE/linux-x86_64
  [ -x "$to/vibe-acp" ] && return
  curl -fsSL "https://github.com/mistralai/mistral-vibe/releases/download/v$VIBE/vibe-acp-linux-x86_64-$VIBE.tar.gz" -o "$W/vibe.tgz"
  echo "$VIBE_SHA  $W/vibe.tgz" | sha256sum -c -
  as_agent mkdir -p "$to"
  as_agent tar -xzf "$W/vibe.tgz" -C "$to"
  as_agent "$to/vibe-acp" --version
}

fetch_t3() {
  at_least "$(as_agent t3 --version 2>/dev/null | sed 's/^t3 v//')" "$T3" && return
  curl -fsSL "https://raw.githubusercontent.com/pingdotgg/t3code/$T3_COMMIT/scripts/install.sh" -o "$W/t3-install.sh"
  echo "$T3_INSTALLER_SHA  $W/t3-install.sh" | sha256sum -c -
  # The installer checks its download against this list, so check the list against our pin.
  curl -fsSL "https://github.com/pingdotgg/t3code/releases/download/v$T3/SHA256SUMS" -o "$W/t3-sums"
  grep -qE "^$T3_SHA [ *]t3-$T3-linux-x64.tar.gz$" "$W/t3-sums"
  as_agent env T3CODE_VERSION="$T3" sh "$W/t3-install.sh"
}

install_packages() {  # one apt job, because apt runs one at a time
  # The system-wide Docker would run as root, so it is never allowed to start.
  systemctl mask docker.service docker.socket containerd.service
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list
  apt-get -o DPkg::Lock::Timeout=300 update -q
  local docker=()
  dpkg --compare-versions "$(dpkg-query -W -f '${Version}' docker-ce 2>/dev/null)" ge "$DOCKER" ||
    docker=("docker-ce=$DOCKER" "docker-ce-cli=$DOCKER" "docker-ce-rootless-extras=$DOCKER")
  # Node needs libatomic1. The libraries at the end are what T3's own browser needs.
  apt-get -o DPkg::Lock::Timeout=300 install -yq "${docker[@]}" containerd.io docker-buildx-plugin docker-compose-plugin slirp4netns uidmap \
    libatomic1 build-essential pkg-config \
    libnss3 libglib2.0-0t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libdbus-1-3 libx11-6 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxrandr2 libxkbcommon0 libgbm1 libasound2t64 libexpat1 fonts-liberation
}

run_all() {
  local pids=() i=0 bad=0 part
  for part in "$@"; do ( "$part" ) > "$W/$part.log" 2>&1 & pids+=($!); done
  for part in "$@"; do
    if wait "${pids[$i]}"; then echo "ok   $part"; else bad=1; echo "FAIL $part" >&2; tail -25 "$W/$part.log" >&2; fi; i=$((i+1))
  done
  return "$bad"
}
install_packages > "$W/packages.log" 2>&1 & packages=$!
run_all install_node_tools install_gh install_opencode install_vibe fetch_t3
wait "$packages" || { tail -25 "$W/packages.log" >&2; exit 1; }

# --- Docker, running as the agent
as_agent dockerd-rootless-setuptool.sh install > "$W/rootless.log" 2>&1 || { tail -30 "$W/rootless.log" >&2; exit 1; }

# --- T3 marks "agents are working" with a sleep lock, which Ubuntu denies to background users.
# The guard reads that lock, so allow this one kind. It cannot block a shutdown.
cat > /etc/polkit-1/rules.d/60-agent-sleep-lock.rules <<'R'
polkit.addRule(function (action, subject) {
  if (action.id === "org.freedesktop.login1.inhibit-block-sleep" && subject.user === "agent") return polkit.Result.YES;
});
R

# --- T3's browser needs this. `t3 browser setup` does the same, but agents can change that program, so root must not run it.
cat > /etc/apparmor.d/t3-chrome-headless-shell <<'A'
abi <abi/4.0>,
include <tunables/global>

profile t3-chrome-headless-shell /home/agent/.t3/tools/chrome-headless-shell/*/*/chrome-headless-shell flags=(unconfined) {
  userns,

  include if exists <local/t3-chrome-headless-shell>
}
A
apparmor_parser -r /etc/apparmor.d/t3-chrome-headless-shell || echo "Could not load the browser's AppArmor rule." >&2
echo "installed"
