#!/usr/bin/env bash
# Opens the ports Asterisk needs on a Linux VM (Oracle, any VPS). Run once:
#   sudo bash deploy/asterisk/setup-firewall.sh
#
#   5060/udp         SIP — your GSM gateway / softphone registers here
#   10000-10100/udp  RTP — the call audio
#   8088/tcp         ARI — ONLY from Docker's private networks (the backend
#                    container), never from the internet
#
# On Oracle Cloud also add matching Ingress Rules (UDP 5060, UDP 10000-10100)
# in the console: Networking → Virtual Cloud Networks → your VCN → Security
# Lists → Default → Add Ingress Rules (source 0.0.0.0/0, or better, only the
# public IP of your gateway / carrier). Do NOT add 8088 there.
set -euo pipefail

allow() {
  sudo iptables -C INPUT "$@" -j ACCEPT 2>/dev/null || sudo iptables -I INPUT 1 "$@" -j ACCEPT
}

allow -p udp --dport 5060
allow -p udp --dport 10000:10100
# Docker bridge / compose networks live in 172.16.0.0/12.
allow -p tcp --dport 8088 -s 172.16.0.0/12

if command -v netfilter-persistent >/dev/null 2>&1; then
  sudo netfilter-persistent save
else
  echo "iptables-persistent not installed; rules last until reboot (deploy/oracle/setup-server.sh installs it)."
fi
echo "Firewall ready for Asterisk."
