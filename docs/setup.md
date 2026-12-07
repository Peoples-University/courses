# Setup

All accounts belong to **peoplesuniversity@sfpirg.ca**. Never paste the
database password, the Supabase secret (service_role) key or the Google client
secret into chat, issues or code. They go only into the Supabase dashboard and
GitHub's encrypted repository secrets.

## 1. Supabase project

1. Sign in at <https://supabase.com/dashboard> as peoplesuniversity@sfpirg.ca.
   Create an organization on the **Free** plan.
2. **New project**: name `political-economy-101`, region **Canada (Central)**.
   Generate a database password and keep it in the password manager.
3. Note from **Project Settings → API**:
   - Project URL (`https://<project-ref>.supabase.co`) and the project ref.
   - The anon / publishable key. This one is public; the site uses it.

## 2. Google sign-in

1. At <https://console.cloud.google.com>, signed in as
   peoplesuniversity@sfpirg.ca, create a project named
   `political-economy-101`.
2. **Google Auth Platform → Branding** (the OAuth consent screen): app name
   "Political Economy 101", support email peoplesuniversity@sfpirg.ca.
   Audience: **External**. Scopes: only `openid`, `email` and `profile`.
   These basic scopes don't need Google's app verification. Then publish the app
   ("In production") so any Google account can sign in.
3. **Clients → Create client → Web application**.
   - Authorized JavaScript origins: `https://peoples-university.github.io`
   - Authorized redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`
4. In Supabase, **Authentication → Sign In / Providers → Google**: turn it on
   and paste the client ID and client secret.
5. In Supabase, **Authentication → URL Configuration**:
   - Site URL: `https://peoples-university.github.io/political-economy-101/`
   - Redirect URLs: the same address. If the domain changes later, update
     these and the Google client's origins. Accounts are unaffected.
6. Email links (for people without Google and for invited visitors) work with
   Supabase's built-in email. Its sending limit is low, so for a full cohort set
   a custom SMTP sender under **Authentication → Emails**.

## 3. GitHub secrets (lets the database update itself from this repository)

In the repository: **Settings → Secrets and variables → Actions → New
repository secret**:

| Name | Value |
|---|---|
| `SUPABASE_PROJECT_REF` | the project ref from step 1 |
| `SUPABASE_DB_PASSWORD` | the database password from step 1 |
| `SUPABASE_ACCESS_TOKEN` | a token from <https://supabase.com/dashboard/account/tokens> |

Then run **Actions → Update database → Run workflow** once. Later changes to
`supabase/migrations` apply automatically when they reach `main`.

## 4. The first Course Lead

Run once in Supabase's **SQL Editor**, with the lead's sign-in email:

```sql
insert into public.invitations (course_id, email, role)
select id, lower('lead@example.org'), 'lead'
from public.courses where slug = 'political-economy-101';
```

When that person first signs in, they become the Course Lead. From then on
they invite or approve everyone else in the app.
