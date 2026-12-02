# Stepwise — Mobile-First Job Hunt Tracker

A simple, fresh, mobile-first web app for tracking job applications, custom/unlimited per-company interview pipelines, sources, salaries, and interview insights — built to run on **Cloudflare Workers + Cloudflare D1 (SQLite)** on the free tier.

## Features

- **Mobile-first UI**: Bottom-sheet editing, thumb-friendly `+ Track Job` FAB, quick **Next →** step advance directly on cards, light & dark themes.
- **Unlimited customizable steps per company**: Start from a template (`Standard Tech`, `Fast Startup`, `OA + Panel`, `Simple`) or add/insert/rename/reorder/delete as many steps as any company's process requires. Attach round dates and interview prep notes to any step.
- **Rich record fields**: Company name, job title, salary/comp, optional job post URL, job source (with quick-tap chips), work mode (`Remote` / `Hybrid` / `On-site`), location, outcome (`Saved`, `Active`, `Offer`, `Rejected`, `Ghosted`, `Withdrawn`), star/priority, applied date, and next interview reminder.
- **Insights view**: Application-to-interview conversion funnel, source performance breakdown, and upcoming interview schedule.
- **Multi-user IAM with Cloudflare Access JWT**: Verifies `Cf-Access-Jwt-Assertion` (RS256 via `${TEAM_DOMAIN}/cdn-cgi/access/certs`) and isolates applications & custom templates per user in D1.
- **Backup & optional PIN lock**: Export/import full JSON backups anytime, or use `APP_PIN` for simple single-user mode if Cloudflare Access isn't enabled yet.

---

## Run Locally

### Option A: Zero-dependency Python Server (works immediately with Python 3.12+)

```powershell
python dev_server.py
```

Open `http://127.0.0.1:8787`. Data is stored in `.local/dev.db` using the exact same SQL schema as Cloudflare D1.

### Option B: Cloudflare Wrangler (requires Node.js)

```powershell
npm install
npm run db:init:local
npm run dev
```

---

## Deploy to Cloudflare Free Tier (Workers + D1)

1. Install Wrangler / Node.js if not already installed, then authenticate:
   ```powershell
   npm install
   npx wrangler login
   ```
2. Create a free Cloudflare D1 database:
   ```powershell
   npx wrangler d1 create interview-track-db
   ```
3. Copy the `database_id` output into `wrangler.toml`.
4. Apply the SQL migration to your remote D1 database:
   ```powershell
   npm run db:init:remote
   ```
5. **Enable Multi-User IAM with Cloudflare Access (Zero Trust Free Tier)**:
   - Deploy first (`npm run deploy`), then in the Cloudflare Dashboard open **Workers & Pages → interview-track → Settings → Domains & Routes** and click **Enable Cloudflare Access** (or protect your custom domain in **Zero Trust → Access → Applications**).
   - Set your Zero Trust team domain and Application Audience (`AUD`) tag in `wrangler.toml` under `[vars]`:
     ```toml
     [vars]
     TEAM_DOMAIN = "https://<your-team>.cloudflareaccess.com"
     POLICY_AUD = "<your-application-audience-tag>"
     ```
   - *(Alternative single-user mode)* If you don't enable Cloudflare Access, you can set a shared PIN instead: `npx wrangler secret put APP_PIN`.
6. Deploy:
   ```powershell
   npm run deploy
   ```
