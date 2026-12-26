# Runway

A private workspace for a small team: tasks, docs, chat, a shared calendar and meetings in one place.
Think of the parts of Slack, Notion and Asana a handful of people actually use, in one calm app that
only the people you add can open.

It runs on Firebase's free plan (Google sign-in, Firestore, Hosting) with no server and no build
step. Open it on localhost and you get a demo workspace with sample data, stored only in your browser.
It replaces the shared Google Doc we used to run the company from.

Only people on the access list can get in, and they sign in with their Google account.

## What is in it

| Area | What it does |
| --- | --- |
| Home | Today at a glance: the runway strip (next 14 days), your numbers, what is due, what changed |
| Inbox | Mentions, assignments and comments addressed to you, plus unread conversations |
| Tasks | One list of tasks (yours, or everyone's for admins) and projects with a board and a list, assignees, due dates, priorities, labels, checklists, comments |
| Docs | Nested pages with a rich text editor, slash menu, checklists, templates and pinning |
| Chat | Channels and direct messages with mentions, reactions, editing and "create task from message" |
| Calendar | Events and task due dates on one month grid, plus an agenda view |
| Meetings | Voice and video rooms you drop into, with screen sharing, and private notes for every call: who was there, an optional transcript, and a summary written from it |
| People | The access list and roles: admins add and remove people by Google address |
| Search | `Cmd/Ctrl K` jumps to any task, doc, channel, person or action |

### Meetings

Rooms work like a voice channel: join, talk, turn on a camera or share a screen, leave. The call
carries on while you move around the app (there is a small dock in the sidebar).

- **How it connects.** Sound and picture go directly between the browsers in the room (WebRTC).
  Firestore only carries the setup messages, so there is no media server and nothing to pay for.
  This suits a handful of people per room. On networks that block direct connections (some offices
  and campuses) a call will not connect until a relay server is added to `TURN_SERVERS` in
  `public/js/config.js`.
- **Who can be in a call.** Any member can join a room, and everyone in it sees them arrive (a
  tile, and a short "joined" notice). Nobody can listen unseen: a connection is only set up with
  someone listed in the room, the rules stop anyone writing a room entry or a setup message under
  another person's name, and the call engine ignores senders who are not on the room's list. Sound
  and picture are encrypted between the browsers.
- **Meeting notes.** Every call gets one record, listed on the Meetings tab: when, how long, who was
  there. Only the people who were in the call can read it, plus the CTO and CEO, who can read all of
  them (`meetingNotes` in `firestore.rules`). People are added by joining the call while it is
  running; once it has ended, or has shown no sign of life for five minutes, nobody can be added, and
  a finished meeting cannot be reopened.
- **The listener.** The first person in the room, and the CTO, CEO and admins, can turn it on; everyone
  in the room sees that it is on. Each person's speech is written down on their own computer by
  [Whisper](https://github.com/openai/whisper) (open source, MIT) running in the browser through
  [transformers.js](https://github.com/huggingface/transformers.js) (Apache 2.0). No audio is sent to
  a transcription service. The model (about 130 MB) is downloaded from the Hugging Face hub the
  first time and cached. What is said is kept in the meeting's notes.
- **The summary.** When the listener stops, or the last person leaves, a summary is written from the
  transcript: a short overview, main points, takeaways and next steps. It is written on the
  computer of whoever stopped it, by [Phi-3.5 mini](https://huggingface.co/microsoft/Phi-3.5-mini-instruct)
  (open source, MIT) running on the graphics card. Nothing is sent to an AI service. The model is
  about 2.3 GB, downloaded once per computer, and needs a browser with WebGPU (recent Chrome, Edge
  or Safari). It is a small model, so a summary can contain mistakes; the transcript sits under it.
  Anyone who can read the notes can write the summary again.

### Things that work in the background

These add no controls to the screens until you use them.

- **Repeating tasks.** Set "Repeat" on a task (every day, weekday, week, 2 weeks, month, year).
  Completing it creates the next one with the next due date and a fresh checklist.
- **Quick task shorthand.** End a quick task title with a day, a person or a priority and they are
  filled in for you: `Call the bank tomorrow @sam !high`, `Pay franchise tax 3/1`, `Send deck by friday`.
  Days: `today`, `tomorrow`, `mon`…`sunday`, `next week`, `dec 30`, `12/30`. Priority: `!urgent` `!high` `!medium` `!low`.
- **Attachments.** Drop or paste a file (or screenshot) onto an open task or into a conversation,
  up to 10 MB each. Images open in a viewer; everything else downloads.
- **Notifications.** Mentions, assignments, comments on your tasks and direct messages raise a
  desktop notification when Runway is in a background tab (turn it on in Settings), or a small
  toast when you are in Runway but looking at something else.
- **Rename in place.** Click a project's name to rename it.
- **Google Calendar (optional, off by default).** Signing in also makes a calendar in each person's
  own Google Calendar, named after your team ("Your team Runway"), and copies the Runway calendar
  into it: events, and task due dates as all-day entries. People who were already signed in are
  asked once. See [Google Calendar](#google-calendar) for how it works and how to turn it on.

## How it is built

No build step. The app is static ES modules served as they are.

- **UI**: [Preact](https://preactjs.com) + [htm](https://github.com/developit/htm) served from this site (`public/vendor`, imported through `public/js/lib.js`)
- **Data and sign-in**: Firebase Authentication (Google only) and Cloud Firestore, with realtime sync and an offline cache
- **Hosting**: Firebase Hosting
- **Access control**: `firestore.rules`. The browser config in `public/js/config.js` is not a secret; the rules are what keep data private.

```
public/
  index.html
  css/base.css          design tokens and shared components
  css/<screen>.css      one stylesheet per screen
  js/app.js             boot, sign-in gate, sidebar, routing, command palette
  js/data.js            app state and every write (tasks, docs, chat, events, members, activity)
  js/store.js           storage backend: Firestore in production, localStorage in demo mode
  js/ui.js              shared components (buttons, menus, modals, pickers, composer, toasts)
  js/util.js            dates, search scoring, HTML sanitizer
  js/router.js          hash router
  js/actions.js         cross-screen entry points
  js/gcal.js            optional mirror of the calendar into each person's Google Calendar
  js/views/             one module per screen, loaded on demand
firestore.rules         who can read and write what
firebase.json           hosting config and security headers
tools/serve.py          local dev server
tools/check.sh          syntax check without Node (macOS)
```

### Access model

- `/members/{email}` is the access list. Being on it is what lets a Google account in.
- The first person to sign in on a fresh project becomes the CTO (stored as `owner`). That can happen exactly once.
- Roles: **Member**, **Admin** and **CEO** (identical to each other), **CTO** (stored as `owner`).
  - Member: reads and comments on everything; adds, edits and removes their own tasks (assigned to
    them, or unassigned ones they added); cannot give tasks to other people.
  - Admin and CEO: also manage everyone's tasks, add and remove people, change roles, rename the
    workspace, delete anyone's messages.
  - CTO: the same as Admin, and nobody can change or remove them; the role cannot be handed out.
- Nobody changes their own role or removes themselves. Members can edit their own profile.
- Direct messages are readable only by the two people in them. Everything else is shared with all members.
- A direct message's id is its two addresses, and the rules check the id against the participants,
  so nobody can create a conversation under an id that belongs to two other people.
- Doc content is HTML and is sanitized on paste and on load (`sanitizeHtml` in `js/util.js`). The
  Content-Security-Policy in `firebase.json` only allows scripts from this site and the pinned Firebase
  SDK path.
- Signing out, or being removed, clears the offline copy of the workspace from that browser.

### How it is protected

- **In transit:** HTTPS only. Plain HTTP redirects, and the HSTS header tells browsers never to try it.
- **At rest:** Firestore encrypts everything it stores. Signing out wipes the copy kept in the browser.
- **Calls:** sound and picture are encrypted between the browsers (WebRTC's DTLS-SRTP).
- **Access:** every read and write is checked by `firestore.rules` against the member list. Nothing is
  readable without a verified Google sign-in that is on the list.
- **Page hardening:** a strict Content-Security-Policy (no inline scripts, named hosts only), no framing
  by other sites. Preact and the transcriber library are served from this site (`public/vendor`), so
  no outside server can change what runs. The speech engine still downloads from a CDN and is refused
  unless it matches a known fingerprint.
- **Written content:** doc content goes through an allowlist sanitizer; attached files are only ever
  shown as images or downloaded, never opened as pages.

Not covered: content is not end-to-end encrypted (Google, as the host, could technically read it).

## Run it locally

```bash
python3 tools/serve.py
```

Then open http://localhost:4317. On localhost the app always runs in **demo mode**: a seeded sample
workspace stored in your browser only, so development never touches the real workspace. (To point a
local copy at Firebase, run `localStorage.setItem('runway.live', '1')` in the browser console and reload.)
Use "Reset demo data" in the user menu (bottom of the sidebar) to start over.

Check syntax after editing (macOS, no Node needed):

```bash
tools/check.sh
```

## Deploy

One-time setup (needs the Firebase CLI: `npm install -g firebase-tools`, then `firebase login`):

1. Create a Firebase project and a web app in it, and copy the web config into `public/js/config.js`.
   Keep `authDomain` as `<project-id>.firebaseapp.com` and share that address as the site link
   (it is the same site as `<project-id>.web.app`). Using `web.app` for sign-in also works, but only
   after adding `https://<project-id>.web.app/__/auth/handler` to the OAuth client's redirect URIs
   in Google Cloud.
2. In the Firebase console: Authentication, enable the **Google** provider. Firestore, create the database.
3. Put the project id in `.firebaserc`, and in `firebase.json` replace `YOUR-PROJECT-ID` in the
   Content-Security-Policy's `frame-src` (sign-in is blocked until it matches your `authDomain`).
4. Set `ORG_NAME` in `public/js/config.js` to your team's name.
5. Optional: turn on the [Google Calendar](#google-calendar) mirror.

Every deploy after that:

```bash
firebase deploy
```

That publishes `public/` and `firestore.rules`. **Sign in straight away, before sharing the link**:
the first Google account to sign in on a fresh project becomes the CTO. Then add teammates under People.

After the first deploy, check these once with two accounts (none of it can be tested locally,
because demo mode has no security rules): create a channel and post in it at once; open a direct
message from each side; react to the other person's message; delete a task that has the other
person's comment, then undo; remove the second account while it is signed in. Watch the browser
console for `[store]` errors and Content-Security-Policy reports throughout.

### Known limits

- Docs are last-save-wins per page: two people typing in the same page at the same moment do not merge.
- A page is capped at about 1 MB of text by Firestore.
- Attachments are stored in Firestore in pieces (Firebase Storage needs a paid plan), so they are
  capped at 10 MB each and count against the free plan's 1 GB of storage. Link big files instead.
- Notifications only fire while Runway is open in a browser tab. Email and phone push need a server,
  which the free plan does not include.
- Drag and drop needs a mouse; on touch screens use the menus instead.
- Members are trusted: the rules stop outsiders and protect roles and direct messages, but they do
  not validate every field a member writes.

## Adding someone

People, Add person, enter their Google address, send them the site link. They sign in with that
exact Google account. Removing them from People blocks every new request from that account at once.

## Credits

- Interface craft follows [unslop](https://github.com/heydamir/unslop) by Damir Sokolovsky ([@heydamir](https://x.com/heydamir)), CC BY 4.0
- Icons: [Lucide](https://lucide.dev), ISC License
- Type: [Geist](https://vercel.com/font) and Geist Mono, SIL Open Font License

## Google Calendar

Off by default. To turn it on:

1. In the [Google Cloud console](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com),
   pick the Firebase project and enable the **Google Calendar API**.
2. Set `GOOGLE_CALENDAR = true` in `public/js/config.js` and deploy.
3. Sign in and check that a calendar named after your team appears in Google Calendar.

How it behaves:

- A fresh sign-in asks Google for calendar access in the same window, then makes the calendar.
  Someone who was already signed in gets a one-time prompt the next time they open Runway. There is
  an on/off switch in Settings.
- It goes one way. Runway is the source: entries it made are overwritten if you change them in
  Google Calendar, and entries you add to that calendar yourself are left alone. Entries carry no
  guests, so Google sends no invitations.
- The permission asked for is `calendar.app.created`, the narrowest Google offers: Runway can only
  see and change the calendar it made, not the person's other calendars.
- There is no server. Each person's browser updates their own calendar while Runway is open. Google's
  token lasts about an hour and is kept in memory only; when something has changed after that, the
  next click in Runway opens a Google window that closes by itself.
- Times use the time zone of the browser doing the sync (events in Runway have none).
- Until the OAuth consent screen is verified by Google, people may see an "unverified app" notice
  when they allow it. For a private team that is expected; publishing to strangers needs verification.

The code is in `public/js/gcal.js`; the sign-in side is in `public/js/store.js`, and the
Content-Security-Policy in `firebase.json` allows `https://www.googleapis.com/calendar/v3/`.

## License

[MIT](LICENSE). The files in `public/vendor` keep their own licences (see `public/vendor/README.md`).
