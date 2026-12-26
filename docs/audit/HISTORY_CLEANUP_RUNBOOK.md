# Historical Data Exposure Cleanup & Credential Rotation Runbook

> **STATUS:** Prepared for owner execution. Remote Git history rewriting and credential rotation were **NOT** executed by the agent (explicit owner approval required).

## Why This Is Required
Current `main` and all three live deployments serve sanitized empty `initial_db.js` and exclude `initial_db.json`, `server.js`, `supabase_schema.sql`, `debug_wa_view.png`, and `package-lock.json`. However, older Git commits (prior to `b586340`) remain publicly readable on GitHub via raw commit URLs.

> **Important:** History cleanup removes files from GitHub's repository history going forward, but cannot guarantee erasure of previously cloned copies, search caches, or archives. Treat all historically committed business data and credentials as exposed.

## Step 1 — Rotate Potentially Exposed Credentials
1. **Supabase:** Confirm the current publishable key is scoped strictly with RLS (no `service_role` / `sb_secret_` ever in client code). Rotate any `sb_secret_...` key previously shared in chat, CI, or screenshots via Supabase Dashboard → Settings → API Keys.
2. **Google Apps Script:** If any webhook secret or deployment token was previously exposed, redeploy under a new version with rotated `Script Properties` (`BACKUP_SECRET` / `AUTHORIZED_ADMINS`).
3. **WhatsApp Companion:** Delete `data/.companion_token` to regenerate a fresh CSPRNG 64-hex token; re-pair WhatsApp if session exposure is suspected.
4. **Telegram / SMTP / OAuth:** Rotate any bot token or app password that may have appeared in older configs or screenshots.

## Step 2 — Backup Before Rewriting History
```bash
git clone --mirror https://github.com/kandukurijagan1/fish-billing.git fish-billing-backup.git
```
Keep `fish-billing-backup.git` offline in encrypted storage until verification completes.

## Step 3 — Scrub Sensitive Historical Blobs (`git-filter-repo`)
Install `git-filter-repo` (`pip install git-filter-repo`), then run on a **fresh mirror clone** (NOT your backup):
```bash
git clone --mirror https://github.com/kandukurijagan1/fish-billing.git fish-billing-clean.git
cd fish-billing-clean.git

git filter-repo --invert-paths \
  --path initial_db.json \
  --path initial_db.js \
  --path debug_wa_view.png \
  --path signature.png
```
Re-check that no secrets or customer records remain:
```bash
git log --all --stat -- initial_db.json initial_db.js debug_wa_view.png
```
Re-add the sanitized empty `initial_db.js` / `initial_db.json` (if desired) on `main` afterward.

## Step 4 — Force-Push & Request GitHub Cache Purge (Owner Approval Required)
```bash
git push --force --all origin
git push --force --tags origin
```
- Notify collaborators to re-clone (do not rebase old clones).
- Contact GitHub Support to garbage-collect/purge cached views of old commit SHAs.
- Clear Netlify / Vercel deploy caches and old preview deployments containing historical files.
- Re-verify with `git ls-remote` and an HTTP HEAD check on the old commit URL expecting `404`.
