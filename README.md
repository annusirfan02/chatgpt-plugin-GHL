# GHL Bulk Import: an MCP connector for Claude and ChatGPT

Type your trigger keyword (default: **`GHL import`**) in Claude or ChatGPT with a list of contacts. The connector bulk-imports them into your GoHighLevel sub-account.

> **GHL import**
> Jane Doe, jane@acme.com, +1 555 111 2222
> John Smith, john@smith.co, +1 555 333 4444

**One link for everyone.** Each person signs in with their Google/Gmail account when they add the connector, so you always know who imported what, and you control who's allowed in.

---

## How it works for the people you share it with

1. You send them one link: `https://<your-project>.vercel.app/mcp`
2. They add it as a connector in Claude or ChatGPT and click **Connect**.
3. A Google sign-in window opens and they pick their Gmail account.
4. If their email is on your allowed list, they're connected. If it isn't, they see "Access not allowed".
5. From then on they type **GHL import** + a list. The AI asks *"Do you want any tag applied to this list?"*, they answer with tag(s) or "no", and the contacts go into your GHL.

Every contact they import gets **Source = `AI import (their@gmail.com)`** in GHL, and the server log on Vercel records each import with the email, tags and counts.

## What the tools do

| Tool | Purpose |
|---|---|
| `ghl_import_contacts` | Upserts a list of contacts (structured fields) |
| `ghl_import_contacts_csv` | Does the same from raw CSV text. Common headers are recognised automatically: First Name, Last Name, Email, Phone, Company, Address, City, State, Zip, Country, Website, Source, Tags |
| `ghl_check_connection` | Confirms the server can reach your sub-account |

- **It always asks about tags first.** The server refuses to import until the AI has asked *"Do you want any tag applied to this list?"* If the person says "no", the list goes in with no tags. If they say it up front (*"GHL import, tag fb-leads"* or *"GHL import, no tags"*), it doesn't ask.
- **No duplicates.** It uses GHL's upsert, so existing contacts are updated according to your *Allow Duplicate Contact* setting. Existing tags are never removed.
- **Industry column → custom field.** If the list or Google Sheet has an *Industry* column (also *Business Type*, *Industry/Business Type*, *Industry Type*), it's always saved to the GHL custom field **Industry/Business Type**. The server finds that field by name automatically. If the field doesn't exist in the sub-account, the import stops and says so, rather than dropping the data.
- Each contact needs an email or a phone. Rows with neither are skipped and reported.
- Up to 500 contacts per call. The AI batches bigger lists. It retries automatically if GHL rate-limits.

---

## Setup (one time, about 15 minutes)

### 1. GoHighLevel token

1. In the sub-account, go to **Settings → Private Integrations → Create new integration**.
2. Give it the scopes **contacts.write**, **contacts.readonly**, **locations.readonly** and **locations/customFields.readonly** (View Custom Fields, needed for the Industry mapping), then copy the token (`pit-...`). Paste it without `Bearer` in front.
3. Copy the **Location ID** from **Settings → Business Profile**, or from the URL `/location/<ID>/`.

### 2. Deploy to Vercel (first pass)

1. Push this folder to a GitHub repo.
2. In Vercel, go to **Add New → Project** and import the repo (Express is auto-detected).
3. Note your production URL, e.g. `https://ghl-import.vercel.app`.
4. Under **Settings → Deployment Protection**, turn protection **off** for production. Otherwise Claude and ChatGPT hit a Vercel login wall.

### 3. Google sign-in (Google Cloud Console)

1. Go to <https://console.cloud.google.com> and create a project (any name).
2. Go to **APIs & Services → OAuth consent screen** (now called *Google Auth Platform*):
   - User type **External**, app name e.g. "GHL Import", and your support email.
   - Scopes: only the defaults (`openid`, `email`). No Google verification is needed for these.
   - **Publish the app** (set it to *In production*). While it's in *Testing*, only test users you list there can sign in.
3. Go to **Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URI: `https://<your-project>.vercel.app/oauth/google/callback`
4. Copy the **Client ID** and **Client secret**.

### 4. Environment variables (Vercel → Settings → Environment Variables)

| Variable | Value |
|---|---|
| `GHL_API_TOKEN` | your `pit-...` token |
| `GHL_LOCATION_ID` | your Location ID |
| `GOOGLE_CLIENT_ID` | from step 3 |
| `GOOGLE_CLIENT_SECRET` | from step 3 |
| `AUTH_SECRET` | a long random string, 32+ characters (e.g. run `openssl rand -base64 36`, or mash the keyboard for 40+ characters). If you change it, everyone has to reconnect. |
| `PUBLIC_URL` | `https://<your-project>.vercel.app` (must match the Google redirect URI) |
| `ALLOWED_EMAILS` | who may sign in, comma-separated: `you@gmail.com,sarah@gmail.com` |
| `ALLOWED_DOMAINS` | *(optional)* allow a whole company domain: `yourcompany.com` |
| `TRIGGER_KEYWORD` | *(optional)* defaults to `GHL import` |
| `TRACK_IMPORTER` | *(optional)* `false` stops the Source label from being written |
| `INDUSTRY_FIELD_NAME` | *(optional)* defaults to `Industry/Business Type`; change it if your custom field has a different name |
| `INDUSTRY_FIELD_ID` | *(optional)* the custom field's ID, to skip the name lookup |

Then click **Redeploy**.

**Adding or removing people:** edit `ALLOWED_EMAILS` and redeploy. A removed person is blocked on their next request. Nobody else is affected. (`ALLOW_ANY_GOOGLE_ACCOUNT=true` would let *anyone* with a Google account in, which is not recommended because it's your GHL.)

### 5. Connect

**Claude:** go to **Settings → Connectors → Add custom connector**. Name it `GoHighLevel Import`, set the URL to `https://<your-project>.vercel.app/mcp`, leave the advanced OAuth fields empty, then **Add → Connect** and sign in with Google.

**ChatGPT:** go to **Settings → Apps → Advanced settings** and turn on **Developer mode**. Create an app with the same URL and **Authentication: OAuth**, then sign in with Google. ChatGPT allows write tools only in developer mode, and only on plans that support it (Business, Enterprise and Edu have full support).

Test it by typing **"Check my GHL connection"**.

---

## Notes

- **The trigger keyword** is passed to the AI as an instruction ("when the user types this, import the list"). It's reliable but it isn't a hard-wired switch. In ChatGPT, adding *"When I type 'GHL import', use the GHL Bulk Import app"* to Custom Instructions helps. In Claude, the connector also appears in the **+** menu.
- **Who imported what:** check a contact's **Source** in GHL, or open **Vercel → Logs** and search `[import]` to see every import with email, tags and counts. Updating an existing contact also overwrites its Source; set `TRACK_IMPORTER=false` to avoid that.
- **Sign-in sessions** last 30 days and renew automatically while in use.
- **One sub-account per deployment.** Deploy again with different GHL variables for another location.
- **Other hosts:** `Dockerfile` and `render.yaml` are included; set the same variables.
- **Local testing:** `GHL_BASE_URL`, `GOOGLE_AUTH_URL` and `GOOGLE_TOKEN_URL` can point at mock servers.
