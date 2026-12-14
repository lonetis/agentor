# Agentor worker image. Layer order matters for build caching:
#   1. system packages and tools (rarely change)
#   2. one layer per agent CLI (agentor/agents/<id>/install.sh, bind-mounted —
#      a broken upstream installer is isolated to its own layer)
#   3. the Rex binary
#   4. ONE late COPY of worker/agentor → /opt/agentor (Agentor's own scripts),
#      so editing a script never re-downloads the CLIs
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# System packages: dev tools, the display stack (Xvfb, fluxbox, x11vnc, noVNC),
# desktop automation (maim, xdotool), SOCKS5 proxy (microsocks), sshd (ssh app),
# firewall (dnsmasq, ipset, iptables), iproute2 (`ss`, used by the boot scripts).
RUN apt-get update && apt-get install -y \
    git \
    tmux \
    curl \
    wget \
    build-essential \
    python3 \
    python3-pip \
    python3-venv \
    ripgrep \
    fd-find \
    sudo \
    ca-certificates \
    locales \
    gnupg2 \
    xvfb \
    fluxbox \
    x11vnc \
    novnc \
    websockify \
    procps \
    psmisc \
    iproute2 \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-noto-color-emoji \
    fontconfig \
    libnss3 \
    libatk-bridge2.0-0 \
    libgtk-3-0 \
    libgbm1 \
    libasound2t64 \
    jq \
    neovim \
    vim \
    nano \
    less \
    htop \
    btop \
    tree \
    unzip \
    zip \
    tar \
    gzip \
    openssh-client \
    openssh-server \
    rsync \
    strace \
    dnsutils \
    net-tools \
    iputils-ping \
    file \
    man-db \
    microsocks \
    dnsmasq \
    ipset \
    iptables \
    maim \
    xdotool \
    && rm -rf /var/lib/apt/lists/*

# Node.js 26 (Active LTS) + npm
RUN curl -fsSL https://deb.nodesource.com/setup_26.x | bash - && \
    apt-get install -y --no-install-recommends nodejs && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Playwright + its version-matched Chromium & Firefox in a shared location the
# agent user (uid 1000, created below) can read — and write, so `npx playwright
# install` of another version works at runtime. Owned in the same layer: a
# later chown would copy the browsers into a second layer. (No separate Firefox
# package: Playwright's is the one.)
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install -g playwright && \
    npx playwright install --with-deps chromium firefox && \
    chown -R 1000:1000 /opt/ms-playwright && \
    rm -rf /var/lib/apt/lists/*

# GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg && \
    chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list && \
    apt-get update && apt-get install -y --no-install-recommends gh && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# GitLab CLI (latest release .deb — glab has no apt repository)
RUN GLAB_VERSION=$(curl -fsSL "https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/releases/permalink/latest" | jq -r '.tag_name | ltrimstr("v")') && \
    curl -fsSL -o /tmp/glab.deb "https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_$(dpkg --print-architecture).deb" && \
    apt-get install -y --no-install-recommends /tmp/glab.deb && \
    rm -f /tmp/glab.deb && apt-get clean && rm -rf /var/lib/apt/lists/*

# 1Password CLI (`op`, latest from 1Password's apt repository; the repository
# stays configured, so `sudo apt-get install --only-upgrade 1password-cli` works)
RUN curl -fsSL https://downloads.1password.com/linux/keys/1password.asc \
      | gpg --dearmor -o /usr/share/keyrings/1password-archive-keyring.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/1password-archive-keyring.gpg] https://downloads.1password.com/linux/debian/$(dpkg --print-architecture) stable main" \
      > /etc/apt/sources.list.d/1password.list && \
    apt-get update && apt-get install -y --no-install-recommends 1password-cli && \
    apt-get clean && rm -rf /var/lib/apt/lists/* && \
    op --version

# Chromium (from Debian bookworm — Ubuntu 24.04 only ships a snap wrapper)
RUN curl -fsSL https://ftp-master.debian.org/keys/archive-key-12.asc \
      | gpg --dearmor -o /usr/share/keyrings/debian-bookworm.gpg && \
    echo "deb [signed-by=/usr/share/keyrings/debian-bookworm.gpg] http://deb.debian.org/debian bookworm main" \
      > /etc/apt/sources.list.d/debian-bookworm.list && \
    printf 'Package: *\nPin: origin deb.debian.org\nPin-Priority: 1\n\nPackage: chromium chromium-common chromium-sandbox\nPin: origin deb.debian.org\nPin-Priority: 500\n' \
      > /etc/apt/preferences.d/debian-chromium && \
    apt-get update && apt-get install -y --no-install-recommends chromium && \
    apt-get clean && rm -rf /var/lib/apt/lists/* && \
    rm -f /etc/apt/sources.list.d/debian-bookworm.list /etc/apt/preferences.d/debian-chromium

# Docker Engine (for Docker-in-Docker support, opt-in per environment)
RUN curl -fsSL https://get.docker.com | sh && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# code-server (VS Code in browser)
RUN curl -fsSL https://code-server.dev/install.sh | sh

# VS Code CLI (tunnel mode — native VS Code client connects via Microsoft relay)
RUN ARCH=$(dpkg --print-architecture) && \
    if [ "$ARCH" = "amd64" ]; then VS_ARCH="x64"; else VS_ARCH="arm64"; fi && \
    curl -fsSL "https://code.visualstudio.com/sha/download?build=stable&os=cli-alpine-${VS_ARCH}" \
      -o /tmp/vscode-cli.tar.gz && \
    tar -xzf /tmp/vscode-cli.tar.gz -C /usr/local/bin && \
    rm /tmp/vscode-cli.tar.gz

# OpenSSH server for the `ssh` app: public-key auth only, launched on demand
# (apps/ssh/manage.sh). Host keys are generated per worker, not baked.
RUN mkdir -p /run/sshd /etc/ssh/sshd_config.d && \
    printf 'Port 22\nPermitRootLogin no\nPasswordAuthentication no\nChallengeResponseAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nStrictModes no\nAllowUsers agent\nAuthorizedKeysFile /home/agent/.ssh/authorized_keys\nUsePAM no\nX11Forwarding yes\nPrintMotd no\nAcceptEnv LANG LC_*\n' > /etc/ssh/sshd_config.d/10-agentor.conf && \
    rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub && \
    (systemctl disable ssh.service 2>/dev/null || true)

# Prefer IPv4 for localhost in getaddrinfo (fixes SOCKS5 proxy resolving
# localhost to ::1 when services only listen on IPv4)
RUN echo "precedence ::ffff:0:0/96 100" > /etc/gai.conf

# Generate UTF-8 locale
RUN locale-gen en_US.UTF-8
ENV LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
ENV DISPLAY=:99

# Font rendering: enable subpixel antialiasing and hinting
RUN mkdir -p /etc/fonts/conf.d && \
    printf '<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">\n<fontconfig>\n  <match target="font">\n    <edit name="antialias" mode="assign"><bool>true</bool></edit>\n    <edit name="hinting" mode="assign"><bool>true</bool></edit>\n    <edit name="hintstyle" mode="assign"><const>hintslight</const></edit>\n    <edit name="rgba" mode="assign"><const>rgb</const></edit>\n    <edit name="lcdfilter" mode="assign"><const>lcddefault</const></edit>\n  </match>\n</fontconfig>\n' > /etc/fonts/local.conf && \
    fc-cache -f

# Pre-create X11 socket directory with correct permissions (Xvfb runs as non-root)
RUN mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix

# Non-root agent user with passwordless sudo.
# `useradd` leaves the shadow entry as `!` which sshd reads as "account locked"
# and rejects even for pubkey auth. Replacing it with `*` marks the account as
# "no usable password" (still no password login possible) without flagging it
# as locked — public-key auth then works normally.
RUN userdel -r ubuntu 2>/dev/null || true && \
    useradd -m -s /bin/bash -u 1000 agent && \
    usermod -p '*' agent && \
    printf 'agent ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/agent && \
    chmod 0440 /etc/sudoers.d/agent && \
    usermod -aG docker agent

# Directories the worker needs, owned by agent. /home/agent/.agent-data is the
# agent-data volume's mountpoint (a new named volume copies its ownership).
# The entry points into /opt/agentor (the `agentor` CLI, the environment
# loaders in /etc/profile.d and /etc/bash.bashrc) are set up by
# bin/install-hooks after the late COPY below; BASH_ENV covers every other
# non-interactive bash (docker exec, scripts).
RUN mkdir -p /workspace /home/agent/pids /home/agent/profiles /home/agent/.ssh /home/agent/.agent-data \
             /var/log/agentor && \
    chown -R agent:agent /workspace /home/agent/pids /home/agent/profiles /home/agent/.ssh \
             /home/agent/.agent-data /var/log/agentor && \
    chmod 700 /home/agent/.ssh && \
    printf 'Xft.dpi: 96\nXft.antialias: true\nXft.hinting: true\nXft.hintstyle: hintslight\nXft.rgba: rgb\nXft.lcdfilter: lcddefault\n' > /home/agent/.Xresources && \
    chown agent:agent /home/agent/.Xresources
ENV BASH_ENV=/opt/agentor/lib/env-loader.sh

# Rex (superlogical.com) binary → /usr/local/bin/rex. The Rex gateway container
# (same image, run as root with its own entrypoint) runs it; workers only need
# its terminfo entry xterm-rex, which the tmux client of a Rex tab in the native
# terminal mode runs with (see DockerService.execAttachTmuxWindowPinned).
RUN curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh -s -- --tarball && \
    command -v rex && \
    rex terminfo show > /tmp/xterm-rex.ti && tic -x -o /usr/share/terminfo /tmp/xterm-rex.ti && \
    rm /tmp/xterm-rex.ti && infocmp xterm-rex >/dev/null

EXPOSE 6080 8443

USER agent
ENV PATH="/home/agent/.local/bin:${PATH}"

# Agent CLIs, one layer each (as agent, so their self-updates work). Any other
# agent directory is installed by `install-agents --missing` after the COPY.
RUN --mount=type=bind,source=agentor/agents/claude/install.sh,target=/tmp/agent-install.sh \
    bash /tmp/agent-install.sh
RUN --mount=type=bind,source=agentor/agents/codex/install.sh,target=/tmp/agent-install.sh \
    bash /tmp/agent-install.sh
RUN --mount=type=bind,source=agentor/agents/antigravity/install.sh,target=/tmp/agent-install.sh \
    bash /tmp/agent-install.sh

# Agentor's own files — keep this the last COPY. install-hooks (as root) links
# them into the system; the orchestrator runs the same script when it rebuilds
# the image of an imported worker on a rootfs exported from another image.
COPY agentor/ /opt/agentor/
USER root
RUN /opt/agentor/bin/install-hooks
USER agent
RUN /opt/agentor/bin/install-agents --missing && \
    /opt/agentor/bin/install-agents --clean-home

WORKDIR /workspace

HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=120s CMD tmux has-session -t main 2>/dev/null || exit 1

ENTRYPOINT ["/opt/agentor/bin/boot"]
