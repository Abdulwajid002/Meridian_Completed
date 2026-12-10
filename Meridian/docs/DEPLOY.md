# Deploying Meridian to AWS with a FreeDNS subdomain

A single EC2 instance running everything: Nginx, the Node API, the Python AI
service and PostgreSQL. Roughly 45 minutes start to finish.

**Why one instance and not RDS, ECS or Lambda.** Meridian needs a persistent
filesystem (the WhatsApp session and uploaded resumes live on disk), a real
Chrome (Auto-Apply and lead ingestion drive it), and two long-running
processes that share a database. A single VM gives all three with no moving
parts. RDS would add about $15/month for a database that one small instance
serves perfectly well, and Fargate would make Chrome and the persistent
session into problems you would then have to solve.

---

## 0. Before you start

You need:

- An AWS account with the $100 credit applied
- An SSH key pair, or let AWS create one during launch
- Your GitHub repository pushed and public (or a deploy key for a private one)
- The Google Cloud Console project, if you want Gmail to work

### Set a billing alarm first

Credits do not stop charges after they run out, and a forgotten instance will
quietly eat them.

**Billing → Budgets → Create budget → Zero spend budget**, or set a $10/month
threshold with an email alert. Two minutes now, and you will not get a
surprise.

---

## 1. Choosing the instance

Memory is what decides this, not CPU.

| What runs | Resident memory |
|---|---|
| PostgreSQL 16 | ~150 MB |
| Node API | ~120 MB |
| Python AI service (spaCy + scikit-learn loaded at import) | ~350–450 MB |
| Chrome, while Auto-Apply or WhatsApp is active | ~300–500 MB |
| Ubuntu itself | ~200 MB |

| Instance | RAM | ~$/month | $100 lasts | Verdict |
|---|---|---|---|---|
| `t3.micro` | 1 GB | $7.50 | 13 months | **Will not work** — the AI service alone nearly fills it |
| `t3.small` | 2 GB | $15 | ~6 months | **Recommended** with the 2 GB swap the setup script creates |
| `t3.medium` | 4 GB | $30 | ~3 months | Comfortable, no swap pressure |

Add ~$2.40/month for a 30 GB gp3 volume.

**Take `t3.small`.** The setup script adds swap, which covers the Chrome
spike. Move up to `t3.medium` only if you watch `free -h` during a demo and
see swap being used heavily.

---

## 2. Launch the instance

**EC2 → Launch instance**

| Setting | Value |
|---|---|
| Name | `meridian` |
| AMI | **Ubuntu Server 24.04 LTS (64-bit x86)** |
| Instance type | `t3.small` |
| Key pair | Create one, download the `.pem`, keep it safe |
| Storage | **30 GB gp3** (the 8 GB default fills up — Chrome alone is ~400 MB) |
| Region | Pick the one nearest you; `ap-south-1` (Mumbai) has the lowest latency from Pakistan |

### Security group

Create a new one with exactly these inbound rules:

| Type | Port | Source | Why |
|---|---|---|---|
| SSH | 22 | **My IP** | Not `0.0.0.0/0`. An open SSH port is scanned within minutes of an instance coming up. |
| HTTP | 80 | `0.0.0.0/0` | Certbot needs it, and it redirects to HTTPS afterwards |
| HTTPS | 443 | `0.0.0.0/0` | The site |

**Do not open 5000, 8000 or 5432.** Nginx reaches the two services over
localhost, and the AI service binds to `127.0.0.1` specifically so it cannot
be reached from outside. Opening 5432 puts your database on the public
internet.

> If your home IP changes (most Pakistani ISPs give dynamic addresses), you
> will need to update the SSH rule. That is a minor annoyance and much better
> than leaving it open.

---

## 3. Give it a fixed address

**EC2 → Elastic IPs → Allocate → Associate with your instance.**

Do this before touching DNS. Without it the public IP changes every time the
instance stops, and your subdomain silently points at somebody else's server.

> An Elastic IP is free **while it is attached to a running instance** and
> billed at about $3.60/month when it is not. If you terminate the instance,
> release the IP too.

---

## 4. Connect and prepare the server

```bash
chmod 400 meridian-key.pem
ssh -i meridian-key.pem ubuntu@YOUR_ELASTIC_IP
```

Clone the repository and run the preparation script:

```bash
git clone https://github.com/YOUR_USERNAME/meridian.git ~/meridian
cd ~/meridian
bash deploy/setup-server.sh
```

That installs Node 20, Python, PostgreSQL 16, Nginx, Chrome, certbot and pm2,
and creates a 2 GB swap file. It is safe to re-run and prints the versions it
installed at the end.

---

## 5. Database

```bash
sudo -u postgres psql
```

```sql
CREATE DATABASE meridian_db_fvp;
ALTER USER postgres WITH PASSWORD 'pick-a-long-random-one';
\q
```

Generate the password rather than inventing one:

```bash
openssl rand -base64 24
```

PostgreSQL listens on localhost only by default on Ubuntu. Leave it that way.

---

## 6. Environment files

Generate the three secrets first, and keep them where you can paste them:

```bash
# JWT_SECRET — signs login tokens and Gmail OAuth state
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"

# TOKEN_ENCRYPTION_KEY — 64 hex characters, encrypts stored Gmail tokens
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# INTERNAL_API_KEY — shared between Node and Python; must match in both files
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

> **`TOKEN_ENCRYPTION_KEY` is generated once and never changed.** Changing it
> makes every stored Gmail token undecryptable and every connected user has to
> reconnect. `JWT_SECRET` is safe to rotate — it only logs people out.

```bash
cd ~/meridian/Backend
cp .env.example .env
nano .env
```

The values that must change for production:

```ini
NODE_ENV=production
PORT=5000

DB_HOST=localhost
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=<the password from step 5>
DB_NAME=meridian_db_fvp

JWT_SECRET=<generated above>
TOKEN_ENCRYPTION_KEY=<generated above>
INTERNAL_API_KEY=<generated above>

# This is the CORS origin. It must be the https URL, with no trailing slash.
FRONTEND_URL=https://YOUR_SUBDOMAIN

AI_SERVICE_URL=http://127.0.0.1:8000

# `console` only prints OTP codes to the server log — nobody can sign up.
MAIL_TRANSPORT=smtp
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=<your gmail>
SMTP_PASS=<a Gmail App Password, not your account password>

# No display on a server.
AUTO_APPLY_HEADLESS=true
AUTO_APPLY_ALLOW_LOCAL=false

CHROME_PATH=/usr/bin/google-chrome

# Fill these in after step 11, once the domain works.
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=https://YOUR_SUBDOMAIN/api/emails/oauth/callback
```

Then the AI service:

```bash
cd ~/meridian/freelance-assistant-ai
cp .env.example .env
nano .env
```

```ini
DB_HOST=localhost
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=<the same password>
DB_NAME=meridian_db_fvp

INTERNAL_API_KEY=<the same value as Backend/.env>

OPENROUTER_API_KEY=<your key>
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
LLM_MODE=live

# Turns off uvicorn's auto-reload. Without this the service runs a file
# watcher in a second process and restarts itself whenever a file changes —
# including mid-request during a `git pull`.
ENV=production
```

Lock both files down — they are readable by every user on the box otherwise:

```bash
chmod 600 ~/meridian/Backend/.env ~/meridian/freelance-assistant-ai/.env
```

---

## 7. Install, migrate, build

```bash
# API
cd ~/meridian/Backend
npm ci --omit=dev
npm run migrate
npm run doctor          # tells you what is still missing

# AI service
cd ~/meridian/freelance-assistant-ai
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
python -m spacy download en_core_web_sm
deactivate

# Frontend
cd ~/meridian/freelance-ai-frontend
npm ci
npm run build
sudo mkdir -p /var/www/meridian
sudo cp -r dist/* /var/www/meridian/
sudo chown -R www-data:www-data /var/www/meridian
```

`npm ci --omit=dev` on the API is safe: its only dev dependency is `nodemon`,
which `npm run dev` uses and production does not. The frontend needs its dev
dependencies to build, so it uses a plain `npm ci`.

> **If `npm ci` is killed on the frontend**, it ran out of memory. The swap
> file should prevent it; if it still happens, build the frontend on your
> laptop and copy `dist/` up with `scp`.

---

## 8. Start the services

```bash
cd ~/meridian
pm2 start deploy/ecosystem.config.cjs
pm2 save
pm2 startup                 # prints a command — copy and run it
```

Check both are alive:

```bash
pm2 status
curl -s localhost:5000/api/health
curl -s localhost:8000/health
```

Both should return JSON with `"status":"healthy"`. If one does not:

```bash
pm2 logs meridian-api --lines 50
pm2 logs meridian-ai  --lines 50
```

---

## 9. Nginx

```bash
sudo cp ~/meridian/deploy/nginx-meridian.conf /etc/nginx/sites-available/meridian
sudo nano /etc/nginx/sites-available/meridian      # replace YOUR_DOMAIN
sudo ln -s /etc/nginx/sites-available/meridian /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

Visit `http://YOUR_ELASTIC_IP` — the app should load over plain HTTP. Sign-up
will fail until the domain and CORS are right; that is expected at this point.

---

## 10. The FreeDNS subdomain

1. Register at **[freedns.afraid.org](https://freedns.afraid.org)**
2. **Subdomains → Add**
3. Fill in:

| Field | Value |
|---|---|
| Type | **A** |
| Subdomain | `meridian` (or whatever you like) |
| Domain | pick one from the public list |
| Destination | your **Elastic IP** |

Wait a few minutes, then check from your laptop:

```bash
nslookup meridian.yourchosen.domain
```

It must return your Elastic IP before you go on.

### Choose the shared domain carefully

Let's Encrypt limits certificates to **50 per registered domain per week**.
FreeDNS's popular shared domains — `mooo.com`, `chickenkiller.com` and similar
— are used by thousands of people and regularly hit that ceiling. When they
do, certbot fails with *"too many certificates already issued"* and there is
nothing you can do but wait a week or pick another domain.

**So: scroll past the first few. Pick a domain with a low user count.** FreeDNS
shows how many people use each one. If certbot does fail with that message,
delete the subdomain, create a new one under a different shared domain, and
try again — do not keep retrying the same name, which only burns the quota
further.

---

## 11. HTTPS

```bash
sudo certbot --nginx -d meridian.yourchosen.domain
```

Answer the prompts, and choose **redirect HTTP to HTTPS** when asked. Certbot
edits the nginx file in place, adds the 443 block and reloads.

Renewal is automatic via a systemd timer. Confirm it:

```bash
sudo certbot renew --dry-run
```

Now update the two places that need the real URL:

```bash
nano ~/meridian/Backend/.env
#   FRONTEND_URL=https://meridian.yourchosen.domain
#   GOOGLE_REDIRECT_URI=https://meridian.yourchosen.domain/api/emails/oauth/callback
pm2 restart meridian-api
```

And in **Google Cloud Console → Credentials → your OAuth client**:

- **Authorised JavaScript origins**: `https://meridian.yourchosen.domain`
- **Authorised redirect URIs**: `https://meridian.yourchosen.domain/api/emails/oauth/callback`

The redirect URI must match **character for character**. A trailing slash, or
`http` instead of `https`, produces `redirect_uri_mismatch` and nothing else.

---

## 12. Check it works

```bash
curl -s https://meridian.yourchosen.domain/api/health
```

Then in a browser: sign up, confirm the OTP email arrives, upload a resume,
sync jobs, run matching, generate a cover letter.

```bash
free -h            # how much memory is left, and whether swap is in use
pm2 monit          # live CPU and memory per service
df -h              # disk
```

---

## Two things that behave differently on a server

### Auto-Apply

It opens a browser window for you to check and submit the form. That works
locally because the backend runs on the same machine you are sitting at. On
this server the window opens on the server and nobody sees it.

With `AUTO_APPLY_HEADLESS=true` the scan step still works and is still
genuinely useful — it reads every field, maps your data onto it, and shows you
the result. The *fill* step completes but you cannot see or finish the form.

For the demo, either run Auto-Apply from a local installation, or present the
hosted build as scan-and-review only and say why. This is recorded in the
README's Known limitations and is a defensible scope decision — it is a
property of where the browser runs, not a bug.

### WhatsApp

The session lives on disk at `Backend/.wwebjs_auth/`. It survives restarts, so
you scan the QR once. It does **not** survive terminating the instance.

The QR appears in the app on the Jobs page — you do not need a display on the
server. The scan is done from your phone.

---

## Updating after a code change

```bash
cd ~/meridian
git pull

cd Backend              && npm ci --omit=dev && npm run migrate
cd ../freelance-ai-frontend && npm ci && npm run build
sudo cp -r dist/* /var/www/meridian/

pm2 restart all
```

If you changed anything in the Python service:

```bash
cd ~/meridian/freelance-assistant-ai
source venv/bin/activate && pip install -r requirements.txt && deactivate
pm2 restart meridian-ai
```

---

## When something is wrong

| Symptom | Where to look |
|---|---|
| 502 Bad Gateway | `pm2 status` — a service is down. `pm2 logs meridian-api` |
| 504 after a long generation | `proxy_read_timeout` in the nginx file; it should be 310s |
| CORS error in the browser console | `FRONTEND_URL` in `Backend/.env` does not match the URL you are on |
| `redirect_uri_mismatch` | The string in Google Console differs from `GOOGLE_REDIRECT_URI` |
| OTP never arrives | `MAIL_TRANSPORT` is still `console` — check `pm2 logs meridian-api` |
| A service keeps restarting | `free -h`. If swap is full, move to `t3.medium` |
| Chrome errors in Auto-Apply | `google-chrome --version`, and `CHROME_PATH=/usr/bin/google-chrome` |
| 413 on resume upload | `client_max_body_size` in the nginx file |

```bash
pm2 logs                             # both services, live
sudo tail -f /var/log/nginx/meridian.error.log
sudo journalctl -u nginx -n 50
```

---

## Making the credits last

- **Stop the instance when you are not demoing.** EC2 is billed per second
  while running; a stopped instance costs only its EBS volume (~$2.40/month).
  The Elastic IP keeps the address, so nothing breaks — but note that a
  *stopped* instance's Elastic IP does start billing, so for a long pause,
  stopping still saves the larger share.
- `t3` instances are burstable. Idle time accrues CPU credits, so a demo
  workload on a mostly-idle instance performs better than the baseline
  suggests.
- Watch **Billing → Cost Explorer** weekly. $100 is ample for an FYP if the
  instance is not left running for months after the viva.
- When you are finished: terminate the instance, **release the Elastic IP**,
  and delete the EBS volume. An orphaned volume keeps billing.
