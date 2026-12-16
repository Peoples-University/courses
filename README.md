# Political Economy 101

The course web app for People's University's Political Economy 101: weekly
readings with annotation, slides, videos, practice problems, quizzes, a course
wiki and staff tools.

- **Sign-in and saved work:** [Supabase](https://supabase.com) (free plan,
  Canada Central region). People sign in with Google or an emailed link.
- **Site:** static pages on GitHub Pages, beside the
  [People's University website](https://peoples-university.github.io/website/).
- **Readings, slides and videos** stay in Google Drive, Google Slides and
  YouTube. The site points at them; restricted Drive folders are shared with
  each approved person.

## Roles

Participant, Facilitator and Course Lead. Who can see what is
enforced by the database's row-level security rules in
[`supabase/migrations`](supabase/migrations), not by the page. The main rules:

- Annotations and slide notes are private unless their owner shares them with
  chosen participants or with the facilitator team. The Course Lead sees every
  annotation set and every shared slide note.
- Facilitator annotation sets are visible to everyone in the course.
- In a set shared as "everyone can edit", each person changes only their own
  notes. Questions for the facilitators are seen by their author and staff;
  staff can reply but not change the question.
- The Class List, Evaluations, Approvals and quiz answer keys are staff-only.
- Practice answers, quiz attempts and grades are visible to their author and staff.
  Staff can add grades and comments but cannot change the answers.
- Everyone in the course reads the Wiki. Participants request terms (seen by
  them and staff until approved) and add new versions to approved pages; only
  facilitators approve, rename, delete or restore pages, and only the Course
  Lead deletes a page for good. Each person's wiki quotations are their own.
- The Discussion board (General → Discussion) is open to everyone in the course.
  People edit and remove their own posts; facilitators and the Course Lead can
  also remove any post and pin topics, but not rewrite someone else's words.
- New sign-ups wait for the Course Lead's approval unless they were invited.

## Testing the privacy rules

`scripts/test-local.sh` starts a throwaway PostgreSQL, applies the migrations
and runs [`supabase/tests/rls_test.sql`](supabase/tests/rls_test.sql), which
signs in as each role and checks what it can and cannot see or change. The
same tests run on every pull request.

## Setup

See [docs/setup.md](docs/setup.md).

## The site

`site/` is published to GitHub Pages by `.github/workflows/pages.yml`.
`site/app.js` is the course app (first written as a single-person prototype)
and `site/cloud.js` signs people in and connects it to the database. The
Supabase address and publishable key in `cloud.js` are public by design; the
database's privacy rules decide what each person can read or change.
Slide decks are not stored in this public repository.
