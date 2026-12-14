# AI calling in Pakistan — Jazz, Zong, Telenor, Ufone, Onic, PTCL

How to make the AI voice agent call Pakistani numbers **without paying
international rates**, which keys you need, where to get them and where to
put them.

## 1. Pick a route

None of the Pakistani mobile operators (Jazz, Zong, Telenor, Ufone, Onic) offer a
public "voice API" with keys you can sign up for. These are the routes that work:

| Route | Cost per minute | What you need | Lead sees |
|---|---|---|---|
| **A. Softphone test** (Asterisk + Zoiper app) | **Free** | Nothing but a phone with the Zoiper app | — (rings the app, not a real number) |
| **B. Your own SIM** (Asterisk + GSM gateway) | Your SIM's normal local rate / bundle minutes | A 1-port GSM/VoIP gateway (GoIP, Dinstar, Yeastar TG) + prepaid SIM | Your real Jazz/Zong/… number |
| **C. Business SIP trunk** (Asterisk + carrier trunk) | Carrier's business tariff | Company NTN + CNIC; contract with PTCL / Nayatel / Wateen / Jazz or Zong Business | Your business number / UAN |
| **D. Verified caller ID on Telnyx / Twilio** | Twilio ≈ **$0.18/min (~Rs 50/min)** to PK mobiles; Telnyx usually less | An account + card; verify your SIM with a code | Your number (not guaranteed over international routes) |

**For the FYP demo, use A first (free) and then B (one SIM, a few rupees a
call).** C is the production path for a real company. D needs no hardware but
costs the most per minute.

Routes A–C all use the new **"Your own SIM or local SIP trunk (Asterisk)"**
connection type. Asterisk is free, open-source phone-system software. The
backend asks it to dial the lead. When the lead answers, Asterisk streams the
call audio to the backend, and the same AI agent (STT → LLM → TTS) talks to
them.

```
Backend ──ARI (HTTP)──► Asterisk ──SIP──► GSM gateway [SIM] ──► Jazz/Zong network ──► Lead
   ▲                       │
   └──AudioSocket (TCP)────┘  call audio both ways once answered
```

## 2. Keys and details — what, where from, where to put them

| What | Where you get it | Where it goes |
|---|---|---|
| ARI password | You choose it (`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`) | `deploy/asterisk/config/ari.conf` **and** `ASTERISK_ARI_PASSWORD` in `nestjs-backend/.env` |
| ARI URL | `http://127.0.0.1:8088` (same machine) or `http://host.docker.internal:8088` (Oracle Docker stack) | `ASTERISK_ARI_URL` in `nestjs-backend/.env` |
| Gateway password | You choose it | `deploy/asterisk/config/pjsip.conf` (`gsm-gateway-auth`) **and** the gateway's web panel |
| Softphone password | You choose it | `pjsip.conf` (`test-phone-auth`) **and** the Zoiper app |
| Carrier SIP server / username / password / DID | From the carrier when you sign the SIP trunk contract (§5) | `pjsip.conf` section (b) `carrier-trunk` |
| Your SIM / business number | The SIM or the trunk | Settings → Phone Numbers → Attach number |
| Twilio Account SID + Auth Token *(route D only)* | console.twilio.com → Account Info | Settings form, or `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` in `nestjs-backend/.env` |
| Telnyx API key + Call Control app ID *(route D only)* | portal.telnyx.com → Keys & Credentials; Voice → Call Control Applications | Settings → Phone Numbers form |

Every field in **Settings → Phone Numbers** has a "How to get these details"
panel with the same steps for that provider. Each carrier also has a short
paragraph explaining what it offers and whom to call.

## 3. Start Asterisk

### On a Linux server (Oracle Always Free VM, any VPS, Raspberry Pi)

```bash
cd deploy/asterisk
nano config/ari.conf      # set the ARI password
nano config/pjsip.conf    # set gateway/softphone passwords; external_media_address = server public IP
sudo bash setup-firewall.sh
docker compose up -d --build
docker exec -it asterisk asterisk -rx "module show like audiosocket"   # must list app_audiosocket
```

In Oracle Cloud also add Ingress Rules for **UDP 5060** and **UDP 10000-10100**
(Networking → VCN → Security Lists). **Never open 8088.**

`nestjs-backend/.env` on the server:

```env
ASTERISK_ARI_URL=http://host.docker.internal:8088   # backend in the deploy/oracle Docker stack
ASTERISK_ARI_USERNAME=ai-agent
ASTERISK_ARI_PASSWORD=<same as ari.conf>
```

`deploy/oracle/docker-compose.yml` already wires up the AudioSocket port and
the callback URL. Redeploy the backend afterwards.

### On the Windows laptop (Docker Desktop)

```powershell
cd deploy\asterisk
docker compose -f docker-compose.windows.yml up -d --build
```

`nestjs-backend/.env`:

```env
ASTERISK_ARI_URL=http://127.0.0.1:8088
ASTERISK_ARI_USERNAME=ai-agent
ASTERISK_ARI_PASSWORD=<same as ari.conf>
AUDIOSOCKET_BIND_HOST=0.0.0.0
AUDIOSOCKET_ADVERTISE_ADDRESS=host.docker.internal:9093
ASTERISK_CALLBACK_URL=http://host.docker.internal:3001/api
```

In `pjsip.conf`, set `external_media_address` and `external_signaling_address`
to the laptop's Wi-Fi IP (from `ipconfig`). The gateway or phone must be on
the same Wi-Fi. If Windows Firewall asks, allow Docker on private networks.

## 4. Connect a phone line

### Route A — free softphone test

1. Install **Zoiper** (Android/iOS) on any phone on the same network (or anywhere, on a VPS).
2. Add a SIP account: user `test-phone`, password from `pjsip.conf`, domain = server/laptop IP.
3. In the app: Settings → Phone Numbers → Attach number → carrier *Other* (or any) →
   *Your own SIM or local SIP trunk (Asterisk)* → number = any number of yours →
   dial string `PJSIP/{national}@test-phone` → Attach & verify.
4. Run a campaign with one lead: the app rings, answer it and talk to the agent.

### Route B — your own Jazz / Zong / Telenor / Ufone / Onic SIM

1. Buy a 1-port GSM/VoIP gateway (GoIP-1, Dinstar DAG/UC, Yeastar TG100). They
   are sold in local electronics markets and online. Put a biometric-verified
   prepaid SIM in it and buy a minutes bundle.
2. Gateway web panel (default IP is in its manual): *Config mode* = SIP / single
   server, *SIP server* = Asterisk IP, port 5060, *username* `gsm-gateway`,
   *password* from `pjsip.conf`. Set *GSM → Dial plan* to send the dialled
   number as-is.
3. Check registration: `docker exec -it asterisk asterisk -rx "pjsip show endpoints"`.
   `gsm-gateway` should show *Avail*.
4. Settings → Phone Numbers → Attach number → **Jazz** (or Zong/Telenor/…) →
   *Your own SIM or local SIP trunk (Asterisk)* → number = the SIM's number →
   dial string `PJSIP/{national}@gsm-gateway` → Attach & verify.

Placeholders in the dial string: `{national}` = `03001234567` (what SIM gateways
expect), `{e164}` = `+923001234567`, `{digits}` = `923001234567`.

> Keep SIM-gateway volumes modest. Operators flag SIMs that make hundreds of
> short automated calls. PTA treats "SIM boxes" that bypass international
> routes as illegal, and is tightening SIM rules. One SIM making local calls
> for a university demo is not that, but for a real business use a SIP trunk
> (route C).

### Route C — business SIP trunk

Ask the carrier for **"a SIP trunk for outbound calls from our own IP-PBX
(Asterisk), N concurrent channels"**. You'll typically need the company NTN, the
authorised person's CNIC and the business address. You get back a SIP server
address, a username/password (or IP authentication, where they whitelist your
server IP) and DID/UAN numbers.

| Carrier | Whom to contact | Notes |
|---|---|---|
| **PTCL** | ptcl.com.pk → Business, helpline 1218 → corporate sales | SIP trunks / IP-PBX lines for companies |
| **Nayatel** | nayatel.com → Business → Voice, 051-111-11-44-44 | SIP trunks with flexible channels (Isb/Rwp/Lhr/Fsd …) |
| **Wateen** | wateen.com → Voice → enterprise sales | SIP & PRI trunks nationwide |
| **Jazz Business** | jazz.com.pk/business → Enterprise Telephony / Smart Contact Center, 0300-0160-160 | SIP-based contact-centre platform; ask for a SIP trunk |
| **Zong Business** | zong.com.pk/business → Voice Solutions, 310 → corporate sales | Business Lines, PRI and SIP-based voice |
| **Telenor / Ufone** | 345 (Telenor), 333 (Ufone) → corporate sales | Both are now in the PTCL group; trunks come via PTCL |
| **Onic** | — | Digital-only Ufone brand, no business products; use route B |

Uncomment section **(b)** in `pjsip.conf`, fill in the details, then restart
with `docker compose restart`. In the app, use the dial string
`PJSIP/{national}@carrier-trunk` (some carriers want `{digits}` or `{e164}`, so
ask them).

### Route D — no hardware, pay per minute

Settings → Phone Numbers → Attach → your carrier → *Telnyx* or *Twilio* →
follow the "How to get these details" steps → **Send code** to verify your SIM.
On a Twilio trial, enable Pakistan under Voice → Settings → Geo permissions.

## 5. Troubleshooting

| Symptom | Fix |
|---|---|
| "Cannot reach Asterisk" when verifying | Asterisk not running, or wrong `ASTERISK_ARI_URL`. `curl -u ai-agent:PASS http://127.0.0.1:8088/ari/asterisk/info` should return JSON |
| "provider rejected these credentials" | ARI username/password differ between `ari.conf` and `.env` |
| Call marked *failed* immediately | Gateway/trunk not registered (`pjsip show endpoints`), SIM out of balance or signal, wrong dial-string format |
| Lead's phone rings, agent says nothing | Backend AudioSocket not reachable. Check the backend log for "AudioSocket server … listening" and that `AUDIOSOCKET_ADVERTISE_ADDRESS` is reachable from Asterisk |
| Connected but no audio one way | NAT: set `external_media_address` in `pjsip.conf`, open UDP 10000-10100 |
| Calls stay "initiated" when nobody answers | `func_curl` missing or `ASTERISK_CALLBACK_URL` unreachable from Asterisk: `asterisk -rx "module show like curl"` |

Watch a call live: `docker exec -it asterisk asterisk -rvvv`.
