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
   - Site URL: `https://peoples-university.github.io/courses/`
   - Redirect URLs: the same address. (Before the repository was renamed to
     `courses`, this was `.../political-economy-101/`.) If the domain changes later, update
     these and the Google client's origins. Accounts are unaffected.
6. Email links (for people without Google) work with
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

## 4a. More courses

The site holds any number of courses. Each has its own link
(`https://peoples-university.github.io/courses/?course=<link-name>`), its own
members and roles (Participant, Facilitator, Course Lead), its own weeks and
readings, and its own Google Drive folders, Course Syllabus Doc and Google
connection. The site address with no `?course=` lists your courses, or opens
your only one.

- **Site Admins** create courses. `peoplesuniversity@sfpirg.ca` is the first;
  a Site Admin adds others from the course list's **Site Admins** button.
  Being a Site Admin doesn't put you in a course or show you its work.
- **New course** (course list, Site Admins only): title, link name, Course
  Lead's email, blank weeks or a copy of another course (its weeks, readings,
  reading texts, week settings, Facilitator notes and quiz answer keys, but
  nobody's personal work, wiki or class list), Drive folders and Syllabus Doc.
- The Course Lead changes the Drive folders and Syllabus Doc later on the
  Syllabus page, under **Course Settings**, and connects Google there too.

## 5. Google Drive, the Course Syllabus Doc and slides

Reading PDFs, the video copies and the slide decks live in the course's Google
Drive folder ("Political Economy 101"), and the Course Syllabus is a Google
Doc. The site reaches them through a small server function
(`supabase/functions/google`) that uses one Google account, connected once by
the Course Lead. Nobody else needs a Google connection, and Drive sharing
settings stay as they are.

1. In [Google Cloud Console](https://console.cloud.google.com), in the same
   project as the sign-in client, enable three APIs:
   [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com),
   [Google Docs API](https://console.cloud.google.com/apis/library/docs.googleapis.com) and
   [Google Slides API](https://console.cloud.google.com/apis/library/slides.googleapis.com).
2. Add the sign-in client's **client secret** as a GitHub repository secret
   named `GOOGLE_CLIENT_SECRET` (Settings → Secrets and variables → Actions).
   If Google no longer shows the secret, open the client and choose
   **Add secret**. Then run the **Deploy server functions** workflow (Actions
   tab → Deploy server functions → Run workflow). It deploys the function and
   hands it the client ID and secret.
3. Sign in to the site as the Course Lead, open **Syllabus**, and under
   **Google Drive** click **Connect Google Drive**. Choose a Google account that
   can open the Political Economy 101 folder and edit the Course Syllabus Doc,
   and tick every permission. Google may say it hasn't verified the app; choose
   **Advanced → Go to …** to continue.

What the function allows:

- Any approved member: open files inside the Political Economy 101 Drive folder
  (and the video-parts folder). Other files of the connected account are
  refused.
- Staff (facilitators and the Course Lead): read and write the Course Syllabus
  Doc and slide speaker notes.
- Course Lead only: connect, reconnect or disconnect the Google account.

The refresh token is stored in `public.google_connection`, which no signed-in
user can read or write; only the function (service role) uses it.

## 5a. Labs (Jupyter notebooks)

A **Lab** is a week module (staff add it from a week's Overview with
**+ Add a module**). Its notebook is a Colab file inside the course's Drive
folders. Participants read it as a page, make their own copy, run Python in
their browser (Pyodide, loaded from cdn.jsdelivr.net), keep the copy as a Colab
in their own Google Drive (folder "People's University Labs") and submit it.

1. **Reconnect Google Drive** as the Course Lead (Syllabus → Google Drive). The
   function now also asks for `drive.file`, so it can create the course's
   `Submissions` folder and put submitted notebooks in it. Until you reconnect,
   submitting says the course's Google connection needs reconnecting.
2. The connected account must be able to **edit** the course's first Drive
   folder (the first one under Course settings), because `Submissions/<Lab
   title>/` is made there.
3. In Google Cloud Console → **Google Auth Platform → Data Access**, add the
   scope `.../auth/drive.file`. Participants grant only this scope, and only
   when they first save a copy: it lets the site see and change only the files
   it made for them, nothing else in their Drive. It is a non-sensitive scope,
   so it doesn't need Google's verification.

Submissions are recorded in `public.lab_submissions` (participants read their
own; staff read all and change only the grade, status and comments) and appear
on the **Grading** tab.

**Solutions.** A Lab can have a worked solution that only staff see (the
Lab's **Solution** tab). Keep it in a Drive folder named **Staff Only** inside
the course folder (the Political Economy 101 folder has one), then paste its
link in the Lab's settings. The server function refuses to give participants
any file inside a folder whose name starts with "Staff Only", and the
solution's file ID is kept in staff-only data (`staff_content`), not in the
module that participants can read.

## 5b. Adding videos (YouTube links and uploads)

Staff add videos on a week's **Videos** page, in the **Videos Added This
Week** box (**+ Add a Video**). Each video is kept in the course Drive the same
way as the first course videos: the whole file in `Videos/Originals`, and a
copy cut into parts of 7,000,000 bytes in `Videos/Video Playback Parts (for
the course app)`, which the page fetches in order and joins when someone
presses Play. The folders are found (or made) inside the course's first Drive
folder. Videos are listed in `public.course_videos`: participants see ready
ones; staff see, edit, reorder and remove all of them (removing leaves the
Drive files in place).

- **Upload a File.** The page asks the `google` function for a Drive upload
  link (action `video_upload`, staff only) and sends the file straight to
  Google, so large files never pass through the function. This needs the same
  Google connection as Labs (`drive.file`, and edit access to the course's
  first Drive folder; see 5a).
- **Transcripts.** Uploaded videos, and YouTube videos with no captions, get a
  transcript made from their audio with Whisper (faster-whisper, model
  `small.en`; set `WHISPER_MODEL=medium.en` for better accuracy on a fast
  computer). The same worker does it after downloads. Staff can ask again
  with **Make Transcript** / **Redo Transcript**. On a Mac it needs
  `python3 -m pip install --user faster-whisper` once.
- **Download Now.** While a YouTube video is waiting, staff see a **⬇ Download
  Now** button that starts the workflow at once (action `video_run`). To turn it
  on, make a GitHub fine-grained token (Settings → Developer settings →
  Fine-grained tokens; repository: this one only; permission **Actions: Read and
  write**), save it as the repository secret **VIDEOS_DISPATCH_TOKEN**, then run
  **Deploy server functions**, which copies it to the server. Nobody needs to
  paste it again until it expires.
- **From YouTube.** The page adds a waiting row. The **Download course
  videos** workflow (`.github/workflows/videos.yml`, every 15 minutes)
  downloads it the way the Prism download manager does (yt-dlp's nightly
  build with deno as its JavaScript runtime, MP4 up to 720p; see the top of
  `scripts/videos/fetch.mjs`), saves it and its parts in Drive,
  makes the transcript from YouTube's captions and fills in the title, channel
  and length. It uses the repository secrets the other workflows already use
  (`SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF`, `GOOGLE_CLIENT_SECRET`).
  YouTube sometimes asks servers to sign in; the video then shows "Didn't
  work" with that reason. Either add a repository secret **YTDLP_COOKIES**
  (a `cookies.txt` export from a signed-in browser) and press **Try Again**,
  or run the worker on your own computer, where YouTube rarely asks:

  ```sh
  SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SERVICE_KEY=<server key> \
  GOOGLE_CLIENT_ID=<client id> GOOGLE_CLIENT_SECRET=<client secret> \
  node scripts/videos/fetch.mjs     # needs yt-dlp, deno and ffmpeg
  ```

  On a Mac, run `node scripts/videos/fetch.mjs --setup` once: it asks for the
  two secret keys and keeps them in your login Keychain, so after that the
  command above is just `node scripts/videos/fetch.mjs`.

  With the Prism app installed, the script uses Prism's own copies of
  yt-dlp, deno and ffmpeg. Add `DOWNLOADER=prism` to have the Prism app do
  the download itself (turn on Prism → Settings → MCP & CLI first), or
  `YTDLP_COOKIES_FROM_BROWSER=chrome` to use your browser's YouTube sign-in.

## Natural reading voices made ahead

Each reading has two natural (Kokoro-82M) voices whose audio is made once, so
they start straight away instead of being made in the listener's browser.
Facilitators pick the two voices per reading in the reading's **Audio** panel
(Emma and Michael unless changed). The fast device voice stays in the menu.

How it works:

1. When a facilitator or the Course Lead opens a reading, the page cuts the
   text into the short pieces it reads aloud and asks for any piece not made
   yet (`public.tts_chunks`, status `pending`).
2. The **Make reading voices** workflow (`.github/workflows/tts.yml`) runs every
   30 minutes. When pieces are waiting it speaks them on four GitHub runners
   (free for this public repository) with `scripts/tts/generate.mjs` and stores
   32 kbps MP3s in the private Supabase storage bucket `tts`, at
   `<course id>/<voice>/<hash>.mp3`. Only members of the course can download
   them. It needs no new secrets: it looks up the server key with the
   `SUPABASE_ACCESS_TOKEN` and `SUPABASE_PROJECT_REF` secrets that
   **Update database** already uses.
3. Listeners download each piece as it is needed and keep it in the browser.
   A piece that isn't made yet is made in the browser instead.

Storage: about 14 MB per hour of speech per voice. A 30-page reading is
roughly 1.5 hours, so about 40 MB for its two voices. The free Supabase plan
holds 1 GB, enough for roughly 25 readings with two voices each; the
Supabase dashboard shows the bucket's size under Storage.

To make one reading's voices sooner, run the workflow by hand (Actions tab →
Make reading voices → Run workflow) after opening the reading as staff.
GitHub pauses scheduled workflows after 60 days with no commits; running it by
hand starts it again.
