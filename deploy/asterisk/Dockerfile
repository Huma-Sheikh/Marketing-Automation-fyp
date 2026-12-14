# Asterisk 18 (Ubuntu 22.04 package) with the modules the AI agent needs:
# res_ari (REST dialling), app_audiosocket (call audio to the backend),
# func_curl (unanswered-call status), chan_pjsip (GSM gateway / SIP trunk).
# Builds on x86_64 and arm64 (Oracle Ampere A1).
FROM ubuntu:22.04

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      asterisk asterisk-modules ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

ENV TZ=Asia/Karachi
EXPOSE 5060/udp 8088/tcp 10000-10100/udp

# -f foreground, -vvv log calls to `docker logs`, -U drop root.
CMD ["asterisk", "-f", "-vvv", "-U", "asterisk", "-G", "asterisk"]
