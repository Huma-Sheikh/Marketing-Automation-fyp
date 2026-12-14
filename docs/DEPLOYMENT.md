# Deployment guide (100% free)

This guide deploys the whole platform for free: the frontend, backend, Redis,
database, the four AI services, and real AI phone calls. Nothing here needs a
paid plan.

There are two ways to run it:

| | **A. Oracle Cloud (permanent)** | **B. Your laptop + tunnel** |
|---|---|---|
| Link | Permanent, e.g. `https://myfyp.duckdns.org` | Changes every run (`*.trycloudflare.com`) |
| Works when the laptop is off | **Yes, 24/7** | No |
| AI speed on calls | Slower (2 ARM cores) | Faster (your Ryzen laptop) |
| Setup | Oracle account + one script ([§5](#5-permanent-deployment-on-oracle-cloud-the-link-you-share)) | One script ([§6](#6-laptop--tunnel-quick-start-and-backup)) |
| Use it for | **The link you share** with teachers and examiners | Development, and as a backup on presentation day |

## Contents

1. [What runs where](#1-what-runs-where)
2. [One-time setup](#2-one-time-setup)
3. [Getting every key](#3-getting-every-key)
4. [Phone numbers: Twilio, Telnyx, Vapi and your own Jazz/Zong/Telenor/Ufone/Onic/PTCL number](#4-phone-numbers)
5. [Permanent deployment on Oracle Cloud](#5-permanent-deployment-on-oracle-cloud-the-link-you-share)
6. [Laptop + tunnel (quick start and backup)](#6-laptop--tunnel-quick-start-and-backup)
7. [Presentation day checklist](#7-presentation-day-checklist)
8. [Alternative: split free hosting without AI](#8-alternative-split-free-hosting-without-ai)
9. [Troubleshooting](#9-troubleshooting)

---

## 1. What runs where

| Part | Oracle Cloud (A) | Laptop (B) | Cost |
|---|---|---|---|
| Frontend (Next.js), backend (NestJS) | Docker on the VM | Your laptop | Free |
| 4 AI services (Whisper STT, MMS TTS, lead NER + scorer, business sentiment, GGUF LLM) | Docker on the VM | Your laptop | Free |
| Redis (call/email/SMS queues) | Docker on the VM | `Redis` Windows service | Free |
| HTTPS | Caddy + Let's Encrypt | Cloudflare quick tunnel | Free |
| Database (Postgres) | [Neon](https://neon.tech) free tier | Neon | Free |
| AI phone calls | Twilio trial (or Telnyx) | same | Free trial credit |
| Billing demo | Stripe **test mode** | same | Free |
| Email | Resend free tier | same | Free |

Why Oracle: the AI models are about 4.2 GB and need several GB of RAM.
Oracle's Always Free ARM server (2 CPU / 12 GB, sometimes 4 / 24) is the only
free cloud server in 2026 that fits them:
- Render free has 512 MB.
- Hugging Face Docker Spaces now need PRO.
- The DigitalOcean student credit ended in 2026.

---

## 2. One-time setup

You only do this once.

Items 1–3 only matter for the laptop option (B). The Oracle server builds everything in Docker.

1. **Node.js 20+**: already installed (`node --version`).
2. **Redis**: already installed as the Windows service `Redis`. The start script switches it on.
3. **Python venvs**: already exist under each `python-services/*/venv`.
4. **Model files**: already in place (`python-services/*/model(s)/`). Both options use these.
5. **Fill in `nestjs-backend/.env`** (copy `nestjs-backend/.env.example` if it is missing). The minimum is:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | Neon connection string ([§3.1](#31-neon-postgres-database)) |
   | `DB_SSL` | `true` |
   | `JWT_SECRET` | Run `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` and paste the result |
   | `CREDENTIALS_ENCRYPTION_KEY` | Generate the same way. Keep it forever: it encrypts the phone credentials users save. |
   | `CALL_TIMEZONE` | `Asia/Karachi` |
   | `CALL_START_HOUR` / `CALL_END_HOUR` | `0` / `24` for the demo, so calls go out at any time. The default 9–18 blocks evening demos. |
   | Twilio keys | [§3.2](#32-twilio-main-calling-provider) (optional for the platform; users can also add their own) |

   Leave `BASE_URL`, `FRONTEND_URL` and `ALLOWED_ORIGINS` as they are: the Oracle deploy sets them to your domain, and the laptop script sets them to the tunnel links.

6. **Frontend env**: nothing is required. If `nextjs-frontend/.env.local` contains `NEXT_PUBLIC_API_URL=http://localhost:3001/api`, delete that line. The start script overrides it anyway.

---

## 3. Getting every key

### 3.1 Neon (Postgres database)
1. Sign up at <https://neon.tech> (free, no card).
2. **Create project**, then pick the region closest to you (e.g. *AWS Asia Pacific (Singapore)*).
3. **Dashboard → Connection Details**, then copy the connection string. It looks like
   `postgresql://user:pass@ep-xxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`.
4. Put it in `DATABASE_URL` and set `DB_SSL=true`. The tables are created automatically on first start (`DB_SYNCHRONIZE=true`).

### 3.2 Twilio (main calling provider)
1. Sign up at <https://www.twilio.com/try-twilio>. You get free trial credit; no card is needed for the trial.
2. **Console home → Account Info**, copy:
   - **Account SID** (`AC…`) → `TWILIO_ACCOUNT_SID`
   - **Auth Token** (click *Show*) → `TWILIO_AUTH_TOKEN`
3. **Get a number:** Console → *Phone Numbers → Manage → Buy a number*. On a trial, the first US number is free. Put it in `TWILIO_PHONE_NUMBER` as `+1…`.
4. **Allow calls to Pakistan (important):** Console → *Voice → Settings → Geo permissions*, then tick **Pakistan** and save. Calls to `+92` fail until you do this.
5. **Trial limits you will see:**
   - You can only call **verified** numbers, up to 5. Verify your teachers' numbers ahead of time: Console → *Phone Numbers → Verified Caller IDs → Add*, or use the in-app **Send code** flow in [§4](#4-phone-numbers).
   - Every call starts with Twilio's "trial account" message. The person presses any key, then the AI agent speaks.
   - Each call is capped at 10 minutes, with about 4–5 calls at once.

### 3.3 Telnyx (alternative provider)
Telnyx is optional and works side by side with Twilio. Each user adds their own Telnyx account in the app, so there are no server-wide keys.

1. Sign up at <https://telnyx.com/sign-up>. Telnyx usually asks you to verify the account and add credit before outbound calls work. Check the current trial terms on the Telnyx portal.
2. **API key:** Mission Control → *Account Settings → Keys & Credentials → API Keys → Create API Key* (starts with `KEY…`).
3. **Outbound Voice Profile:** *Voice → Outbound Voice Profiles → Add*, then allow the destinations you will call (Pakistan).
4. **Call Control application:** *Voice → Programmable Voice → Call Control Applications → Add*.
   - The Webhook URL can be anything; the platform sends its own per call.
   - Attach the Outbound Voice Profile from step 3.
   - Copy the application **ID** (a long number).
5. **Public key (recommended):** *Keys & Credentials → Public Key*. Copy the base64 key. It lets the backend reject forged call events.
6. In the app, go to **Settings → Phone Numbers → Attach number** and pick your carrier, then **Telnyx**. Paste the API key, application ID and public key.

### 3.4 Vapi (optional)
Vapi runs its own voice assistant; the platform records the transcript and scores the lead.

1. Sign up at <https://dashboard.vapi.ai> (it comes with free credit).
2. Copy your **Private API key** (*Organization → API Keys*), the **Phone number ID** (*Phone Numbers*) and the **Assistant ID** (*Assistants*).
3. In Vapi, set the assistant's **Server URL** to the URL the app shows under *Attach number → Vapi*, plus a secret.
4. Enter all of these in the app.

### 3.5 Stripe (billing, test mode)
1. Sign up at <https://dashboard.stripe.com> and stay in **Test mode** (toggle at the top).
2. *Developers → API keys*, copy the **Secret key** `sk_test_…` → `STRIPE_SECRET_KEY`.
3. *Product catalog → Add product*, three times (Starter, Pro, Agency) with a monthly price each. Copy each **Price ID** `price_…` into `STRIPE_PRICE_STARTER/PRO/AGENCY`.
4. Webhook (optional, for upgrades to show without a refresh): *Developers → Webhooks → Add endpoint*
   `https://<call link>/api/billing/webhook`, with events `checkout.session.completed`, `invoice.payment_succeeded`, `invoice.payment_failed` and `customer.subscription.deleted`. Copy the signing secret into `STRIPE_WEBHOOK_SECRET`. The call link changes each run, so use the Stripe CLI or skip this for the demo.
5. Pay with test card **4242 4242 4242 4242**, any future date, any CVC.

### 3.6 Resend (email)
1. Sign up at <https://resend.com>, then *API Keys → Create* (`re_…`) → `RESEND_API_KEY`.
2. Without a domain, keep `EMAIL_FROM=onboarding@resend.dev`. Emails then only go to **your own** Resend login email, which is enough to demo an email campaign to yourself.

### 3.7 Lead and business search (optional)
- **Serper** (live lead search): <https://serper.dev> gives 2,500 free searches. Put the key in the root `.env` as `SERPER_API_KEY` and set `SCRAPE_MODE=live`. Without it, set `SCRAPE_MODE=demo` and sample leads are shown.
- **Google Places** (business search): needs a Google Cloud billing account with a card. Without it, business search falls back to Serper.dev Places (`SERPER_API_KEY`, free 2,500 queries) and then OpenStreetMap (free, no key), so results stay real. Demo businesses appear only with `BUSINESS_DEMO_FALLBACK=true`.

---

## 4. Phone numbers

**Settings → Phone Numbers → Attach number.** Pick who the number is with, then how the agent should call from it.

| Your number is with | Ways to connect it |
|---|---|
| Jazz, Zong, Telenor, Ufone, Onic (mobile SIM) | **Own SIM via Asterisk (cheapest)** · Telnyx caller ID · Twilio caller ID · SIP trunk via Twilio BYOC |
| PTCL, Nayatel, Wateen (business SIP trunk) | **Asterisk** · SIP trunk via Twilio BYOC · Twilio / Telnyx caller ID |

> **Cheapest route in Pakistan:** the *Your own SIM or local SIP trunk
> (Asterisk)* option dials through a GSM gateway with your SIM, or a carrier SIP
> trunk, at local rates instead of ≈ $0.18/min on Twilio. A softphone test is
> free. Full guide, keys and carrier contacts: **[PAKISTAN_CALLING.md](PAKISTAN_CALLING.md)**.
| Twilio number | Twilio |
| Telnyx number | Telnyx |
| Vapi number | Vapi |

### Using your current Jazz/Zong/Telenor/Ufone/Onic number (easiest, free)
Pakistani operators do not offer a public API for voice calls. What works is
**caller ID verification**: you prove you own the number, then Twilio/Telnyx
places the calls and shows your number to the person you call.

**With Twilio:**
1. Choose your carrier (e.g. *Zong*), then **Twilio number or verified caller ID**.
2. Type your number, e.g. `0315 1234567`.
3. Leave the SID/token blank to use the platform's Twilio account, or enter your own. Press **Attach & verify**.
4. The number shows *Needs attention*. Press **Send code**.
5. A 6-digit code appears on screen, and Twilio calls your phone.
6. Answer, type the code on the keypad, then press **I entered the code**. The number is now *Verified* and becomes your default.

**With Telnyx:**
1. Choose your carrier, then **Telnyx**, and enter the Telnyx API key and application ID.
2. Press **Send code**. Telnyx texts a code to your phone.
3. Type it in and press **Verify code**.

**Be honest about this in the presentation:** the call travels over the
provider's international route. Pakistani networks may sometimes show a
different caller ID. The conversation itself works either way.

### Your real SIM line at local rates
Without Twilio: run Asterisk from `deploy/asterisk` and use the **Asterisk**
option. See [PAKISTAN_CALLING.md](PAKISTAN_CALLING.md).

With Twilio (paid account), the call can leave through your own carrier:

- a Jazz/Zong/PTCL **business SIP trunk** (ask the operator's enterprise sales), or
- a **GSM gateway** that holds your SIM cards.

Register it in Twilio as a **BYOC trunk** (*Voice → Manage → BYOC Trunks*). In the app, choose **Carrier SIP trunk / GSM gateway (BYOC)** and paste the `BY…` trunk SID. Mention this in the presentation as the scale-up path.

---

## 5. Permanent deployment on Oracle Cloud (the link you share)

This puts the whole platform on a free Oracle Cloud server, with every AI
service included. You get one permanent `https://` link that works 24/7, even
when your laptop is off. Twilio, Telnyx and Stripe webhooks use the same link,
so you set them up once.

```
 anyone ──https──► Caddy (free auto-HTTPS) ─┬─ /api, /audio-stream ──► NestJS ──► Redis, Neon, 4 AI services
                                            └─ everything else ─────► Next.js
```

Files: [`deploy/oracle/`](../deploy/oracle/). Your part is the Oracle sign-up
and creating the server (about 20 minutes). The scripts do the rest.

### 5.1 Create the Oracle account
1. Go to <https://signup.cloud.oracle.com>. Use your real details.
2. Oracle verifies a **debit/credit card**. It may place a small temporary hold, but **Always Free resources are never charged** as long as you stay on the free tier.
3. **Home region:** pick one close to Pakistan, e.g. *UAE East (Dubai)*, *Saudi Arabia West (Jeddah)* or *India West (Mumbai)*. You cannot change it later. Free ARM servers are often easier to get in less busy regions.
4. Keep the account on **Always Free**. Don't click "Upgrade to Pay As You Go" unless you understand the billing.

### 5.2 Create the server (VM)
Console menu: **Compute → Instances → Create instance**.

| Setting | Choose |
|---|---|
| Name | `fyp-server` |
| Image | **Canonical Ubuntu 22.04** (or 24.04) |
| Shape | *Change shape* → **Ampere** → `VM.Standard.A1.Flex`: **2 OCPU, 12 GB memory** (the Always Free maximum shown for your account; use 4 / 24 if it allows) |
| Networking | *Create new virtual cloud network* + *public subnet*, and **Assign a public IPv4 address** = yes |
| SSH keys | **Generate a key pair for me** → **Download private key** (keep this `.key` file safe) |
| Boot volume | *Specify a custom size* → **100 GB** (free up to 200 GB in total) |

Click **Create**. When it is *Running*, copy the **Public IP address**.

> **"Out of capacity for shape VM.Standard.A1.Flex"** is common. Try another
> *Availability domain* in the same form, or retry later (early morning
> often works). It is a capacity limit, not a problem with your account.

### 5.3 Open the web ports
Console: **Networking → Virtual cloud networks → your VCN → Security Lists → Default Security List → Add Ingress Rules**:

| Source CIDR | Protocol | Destination port |
|---|---|---|
| `0.0.0.0/0` | TCP | `80` |
| `0.0.0.0/0` | TCP | `443` |

(Port 22 for SSH is already open. The server's own firewall is opened by the setup script.)

### 5.4 (Optional) A nicer free domain
Without this, your link is `https://<ip-with-dashes>.sslip.io`, e.g. `https://140-238-10-20.sslip.io`. It works immediately with no signup.

For a name like `https://myfyp.duckdns.org`:
1. Go to <https://www.duckdns.org> and sign in with Google/GitHub.
2. Add the subdomain `myfyp` and set its IP to the server's public IP.
3. Pass `-Domain myfyp.duckdns.org` in the next step.

### 5.5 Deploy, one command from your laptop
1. Fill in `nestjs-backend/.env` first ([§2](#2-one-time-setup)). It is uploaded with the code. `BASE_URL`, `FRONTEND_URL` and the service URLs are set automatically from the domain.
2. In PowerShell, from the `Marketing-Automation-fyp` folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\oracle\push-to-server.ps1 `
  -Server 140.238.10.20 `
  -Key "C:\Users\you\Downloads\ssh-key-2026-11-23.key"
# optional: -Domain myfyp.duckdns.org   -AiThreads 4 (if your VM has 4 OCPU)
```

What it does:
1. Packs and uploads the code with your `.env` files (under 1 MB).
2. Uploads the models (about 4.2 GB, **first time only**; this takes a while on a home connection).
3. Installs Docker on the server, opens its firewall and adds swap.
4. Builds every image. The first build takes **30–60 minutes** on the free ARM server, because `llama.cpp` compiles from source.
5. Starts everything with automatic HTTPS and waits until every service is healthy.
6. Prints your link, e.g. **`https://140-238-10-20.sslip.io`**.

**Redeploy after code changes** (fast, no model upload):

```powershell
.\deploy\oracle\push-to-server.ps1 -Server 140.238.10.20 -Key "C:\...\ssh-key.key" -SkipModels
```

### 5.6 After the first deploy
- **Twilio:** nothing to configure. Calls use `https://<domain>/api/twiml/...` automatically.
- **Telnyx:** nothing to configure. The webhook URL is sent with every call.
- **Vapi:** set the assistant's Server URL once to `https://<domain>/api/vapi/webhook`.
- **Stripe:** the webhook can now be permanent: `https://<domain>/api/billing/webhook` ([§3.5](#35-stripe-billing-test-mode)).
- **Calling hours:** `CALL_TIMEZONE=Asia/Karachi` keeps the 9–18 window in Pakistan time even though the server runs on UTC. Use `0` / `24` for any time.

### 5.7 Managing the server
Connect from PowerShell with `ssh -i "C:\...\ssh-key.key" ubuntu@<server-ip>`, then:

| Task | Command |
|---|---|
| Status | `cd fyp/app && sudo docker compose -f deploy/oracle/docker-compose.yml --env-file deploy/oracle/.env ps` |
| Logs of one service | same prefix + `logs --tail 100 -f nestjs` (or `stt-tts`, `llm-service`, `caddy`, …) |
| Restart everything | same prefix + `restart` |
| Stop (frees CPU; the link goes down) | same prefix + `down` |
| Start again | `bash fyp/app/deploy/oracle/deploy.sh` |
| Memory use | `free -h` and `sudo docker stats --no-stream` |

**What to expect from a free 2-core ARM server:**
- Pages, leads, campaigns and billing are fast.
- On a live call, each AI reply takes **about 5–15 seconds** (speech recognition + LLM + voice on CPU), which is slower than on your laptop. The `AI_TIMEOUT_*_MS` budgets (20 s) cover this; raise them if you see the "technical difficulty" line in calls.
- With 4 OCPU / 24 GB, replies are roughly twice as fast (`-AiThreads 4`).

Oracle may reclaim *idle* Always Free servers (very low CPU, network and
memory use over 7 days). With the models loaded, memory use stays well above
that threshold, but log in now and then.

---

## 6. Laptop + tunnel (quick start and backup)

Open PowerShell in the project folder (`Marketing-Automation-fyp`) and run:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-demo.ps1
```

The script:
- checks Node, Redis and the venvs, and downloads `cloudflared` once;
- builds the backend and frontend (2–6 min the first time);
- opens two free tunnels: the **app link** and the **call link**;
- starts the 4 AI services, the backend and the frontend, and waits for every health check;
- prints the link to open.

| Command | What it does |
|---|---|
| `.\scripts\start-demo.ps1 -SkipBuild` | Fast restart, no rebuild (use after the first run) |
| `.\scripts\start-demo.ps1 -Force` | Stops whatever is already using ports 3000/3001/8001–8004 without asking |
| `.\scripts\start-demo.ps1 -NoTunnel` | Local only, at <http://localhost:3000> (no phone calls) |
| `.\scripts\stop-demo.ps1` | Stops everything |

Logs are in `..\logs\` (`backend.log`, `stt-tts.log`, `tunnel-app.log`, …).

> The links change each time the script runs. Run it once before the
> presentation, keep the window open, and share the printed **app link**.

### Making a test call
1. **Settings → Phone Numbers**: attach and verify a number ([§4](#4-phone-numbers)), or rely on the platform `TWILIO_PHONE_NUMBER`.
2. **Leads → Add lead**, using a phone number that is verified on your Twilio trial (e.g. your teacher's mobile).
3. **Campaigns → New** with the *Call* channel, pick the number, then **Start**.
4. The phone rings. On a trial: press a key, the AI greets you, then talk. When you hang up, the transcript and lead status appear in the app.

---

## 7. Presentation day checklist

**The day before**
- [ ] Open your Oracle link and log in; Settings shows all four AI services *healthy*.
- [ ] One complete test call through the Oracle deployment.
- [ ] Also prepare the laptop option (B) as a backup: run `start-demo.ps1` once.
- [ ] Verify the teachers' phone numbers in Twilio (trial accounts call verified numbers only).
- [ ] Twilio **Geo permissions → Pakistan** is enabled.
- [ ] `CALL_START_HOUR=0` and `CALL_END_HOUR=24` are set in `nestjs-backend/.env`.
- [ ] Create a demo account and some leads; register in advance so the dashboard has data.

**One hour before**
- [ ] Plug the laptop in and disable sleep (*Settings → System → Power → Never*).
- [ ] Close Chrome tabs and other heavy apps. The models need most of the 8 GB RAM.
- [ ] Run `start-demo.ps1 -SkipBuild -Force` and wait for **Everything is running**.
- [ ] Open the **app link** on your phone to confirm it works from outside.
- [ ] Open *Settings*: all four AI services should show *healthy*.

**If something goes wrong on the day**

| Problem | Fix |
|---|---|
| University Wi-Fi blocks the tunnel | Switch the laptop to your **phone's hotspot** and run the script again |
| No internet at all | `start-demo.ps1 -SkipBuild -NoTunnel -Force`, then show <http://localhost:3000> on the projector (no calls) |
| A call fails | Show the transcript of yesterday's test call in the app, and the call flow diagram in `docs/ARCHITECTURE.md` |

---

## 8. Alternative: split free hosting without AI

Only if you cannot get an Oracle server. Permanent links, but the AI services
are not included, so their features run in demo mode.

| Part | Free host | Settings |
|---|---|---|
| Frontend | **Vercel**: import the repo, root `nextjs-frontend` | `NEXT_PUBLIC_API_URL=https://<render-app>.onrender.com/api` |
| Backend | **Render** web service, root `nestjs-backend`, build `npm install && npm run build`, start `node dist/main` | Same `.env` as local, plus `NODE_ENV=production`, `BASE_URL=https://<render-app>.onrender.com`, `FRONTEND_URL=https://<vercel-app>.vercel.app`, `REDIS_URL` (below). Leave the `*_SERVICE_URL` variables unset. |
| Redis | **Redis Cloud** free 30 MB (<https://redis.io/try-free>) or **Upstash** | `REDIS_URL=rediss://default:<password>@<host>:<port>` |
| Database | Neon (same as local) | `DATABASE_URL`, `DB_SSL=true` |

Render's free tier sleeps after 15 minutes idle and takes about a minute to
wake up. Open the link a few minutes before you need it.

---

## 9. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Agent says "I had a technical difficulty. Can I call you back?" | An AI step took longer than its budget. Raise `AI_TIMEOUT_CHAT_MS` / `AI_TIMEOUT_STT_MS` in `nestjs-backend/.env`, close other apps, and check `llm.log` / `stt-tts.log`. |
| Campaign starts but nobody is called | Outside the calling hours: the backend log says `Outside calling hours`. Set `CALL_START_HOUR=0`, `CALL_END_HOUR=24`. |
| Call connects, then silence | `stt-tts` is not healthy (check the Settings page). Or the stream was rejected: look for `Rejected media stream` in `backend.log`. |
| `403 Invalid Twilio signature` in `backend.log` | `BASE_URL` differs from the URL Twilio called (e.g. a stale tunnel link). Restart with the script, which sets it automatically. |
| Twilio error 21215 / "geo permission" | Enable Pakistan under *Voice → Settings → Geo permissions*. |
| Twilio error 21219 "unverified number" | Trial account: verify the number you are calling first. |
| "Cannot reach the server" in the browser | The backend is down. Check `backend.log`; most often `DATABASE_URL` is wrong or Neon is paused (open the Neon dashboard to wake it). |
| Redis errors on start | `Start-Service Redis`, or set `REDIS_URL` to a hosted Redis. |
| Script says a port is busy | Another run or terminal is using it. Re-run with `-Force`. |
| Oracle link does not load at all | Ports 80/443 missing in the VCN Security List ([§5.3](#53-open-the-web-ports)); DuckDNS IP wrong; `docker compose ... logs caddy` shows certificate errors |
| `Out of capacity` creating the Oracle VM | Try another availability domain, or retry at a different time ([§5.2](#52-create-the-server-vm)) |
| Oracle build stops with "Killed" | Out of memory while building: re-run `deploy.sh` (it builds one image at a time; swap was added by setup) |
| A service stays `unhealthy` on Oracle | `... logs --tail 100 <service>`: usually a missing model folder (re-run the push without `-SkipModels`) |
| Telnyx call never rings | Check that the Call Control application has an Outbound Voice Profile allowing Pakistan, and that the account has credit. |

---

### What the deployment hardening changed (for reference)
- Redis accepts `REDIS_URL` / password / TLS, so hosted Redis works.
- AI time budgets are configurable (`AI_TIMEOUT_*_MS`), with CPU-friendly defaults.
- The calling window is judged in `CALL_TIMEZONE`, not the server clock (UTC in the cloud).
- Twilio webhooks are signature-checked. Telnyx webhooks are Ed25519-checked when a public key is given.
- The `/audio-stream` WebSocket requires a per-call token, so strangers cannot use your AI compute.
- Caller speech during the agent's "thinking" is answered instead of dropped.
- Calls still ringing count toward the concurrency limit (Twilio trials allow 4–5 at once).
- Answering-machine detection is off by default (it added seconds of silence).
- The free plan's call quota resets monthly (it used to lock the account at 50 calls forever).
- Sign-up never leaves an account without a subscription.
- The Python AI services run inference off the event loop, so health checks stay responsive mid-call.
- The frontend calls `/api` on its own origin (no CORS or localhost leaks on the public link).
- `docker-compose` binds internal ports to `127.0.0.1`. The LLM image builds on ARM.
