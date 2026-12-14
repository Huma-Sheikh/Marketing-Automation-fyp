#!/usr/bin/env bash
# One-time setup of a fresh Oracle Cloud Ubuntu VM (22.04/24.04, ARM or x86).
# push-to-server.ps1 runs this for you; it is safe to run again.
#
#   - installs Docker + the compose plugin
#   - opens ports 80/443 in the VM firewall (Oracle's Ubuntu images ship with
#     iptables rules that REJECT everything except SSH — the #1 reason a site
#     on Oracle "doesn't load" even after opening the ports in the console)
#   - adds swap so compiling llama.cpp and loading the models cannot run out of RAM
set -euo pipefail

log() { printf '\n==> %s\n' "$*"; }

if ! command -v docker >/dev/null 2>&1; then
  log "Installing Docker"
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
else
  log "Docker already installed: $(docker --version)"
fi
sudo systemctl enable --now docker

log "Opening ports 80 and 443 in the VM firewall"
for rule in "-p tcp --dport 80" "-p tcp --dport 443" "-p udp --dport 443"; do
  # shellcheck disable=SC2086
  sudo iptables -C INPUT $rule -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 1 $rule -j ACCEPT
done
if ! dpkg -s iptables-persistent >/dev/null 2>&1; then
  echo iptables-persistent iptables-persistent/autosave_v4 boolean true | sudo debconf-set-selections
  echo iptables-persistent iptables-persistent/autosave_v6 boolean true | sudo debconf-set-selections
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent >/dev/null
fi
sudo netfilter-persistent save >/dev/null

if ! swapon --show | grep -q /swapfile; then
  log "Adding 4 GB swap"
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

log "Server ready: $(nproc) CPU, $(free -g | awk '/Mem:/{print $2}') GB RAM, $(uname -m)"
