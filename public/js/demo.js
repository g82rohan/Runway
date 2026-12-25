// Demo workspace for local development (store MODE 'local'). Never runs against Firebase.
// Seeds a small, plausible sample workspace so every screen has something real to show.

import { store, MODE } from './store.js';
import { uid, todayStr, addDays, htmlToText } from './util.js';

const ALEX = 'alex@northwind.example';
const SAM = 'sam@northwind.example';

export async function ensureDemoData(user) {
  if (MODE !== 'local') return;
  if (await store.get('meta', 'workspace')) return;

  const now = Date.now();
  const min = 60000;
  const hour = 60 * min;
  const day = 24 * hour;
  const today = todayStr();
  const ops = [];
  const add = (path, data, id = uid()) => (ops.push({ op: 'set', path, id, data }), id);

  add('meta', { name: 'Northwind', createdAt: now - 30 * day }, 'workspace');
  add('members', { email: ALEX, name: user.name || 'Alex Rivera', photo: '', uid: 'demo-alex', role: 'owner', title: 'Co-founder, product', invitedBy: ALEX, invitedAt: now - 30 * day, joinedAt: now - 30 * day, lastActiveAt: now, where: '' }, ALEX);
  add('members', { email: SAM, name: 'Sam Okafor', photo: '', uid: 'demo-sam', role: 'member', title: 'Co-founder, engineering', invitedBy: ALEX, invitedAt: now - 29 * day, joinedAt: now - 29 * day, lastActiveAt: now - 40000, where: 'home' }, SAM);

  const project = (name, color, description, order) => add('projects', { name, color, description, archived: false, createdBy: ALEX, createdAt: now - 28 * day, order });
  const launch = project('Launch', 'blue', 'Everything between today and the first studios taking bookings', 1);
  const raise = project('Fundraising', 'amber', 'Pre-seed round', 2);
  const product = project('Product', 'teal', 'App and backend', 3);

  let order = 0;
  const task = (projectId, title, fields = {}) => {
    order += 1000;
    const createdAt = now - (fields.age ?? 5) * day;
    const { age, ...rest } = fields;
    const status = rest.status || 'todo';
    return add('tasks', {
      title, description: '', projectId, status: 'todo', priority: 'none', assignee: null, due: null, labels: [], checklist: [], order, commentCount: 0,
      ...rest,
      createdBy: rest.createdBy || ALEX, createdAt, updatedAt: createdAt, completedAt: status === 'done' ? now - 1 * day : null,
    });
  };

  const tCard = task(launch, 'Shortlist payment providers', {
    status: 'doing', priority: 'high', assignee: ALEX, due: addDays(today, 1), labels: ['partners'], commentCount: 2,
    description: 'We need card payments and weekly payouts to studios. Compare three providers on fees, time to go live and what their sandbox supports.',
    checklist: [
      { id: uid(8), text: 'Request sandbox access from all three', done: true },
      { id: uid(8), text: 'Fee comparison table', done: true },
      { id: uid(8), text: 'Intro call with the second provider', done: false },
    ],
  });
  task(launch, 'Waitlist email sequence, three messages', { status: 'todo', priority: 'medium', assignee: SAM, due: addDays(today, 3), labels: ['marketing'] });
  task(launch, 'Privacy policy review with counsel', { status: 'review', priority: 'medium', assignee: ALEX, due: today, labels: ['legal'] });
  task(launch, 'Landing page: pricing section copy', { status: 'done', priority: 'low', assignee: SAM, due: addDays(today, -2), labels: ['marketing'] });
  task(launch, 'Recruit ten studios for the pilot', { status: 'todo', priority: 'high', assignee: ALEX, due: addDays(today, 9) });
  task(launch, 'App Store listing and screenshots', { status: 'todo', assignee: null, due: addDays(today, 16) });

  task(raise, 'Pre-seed deck, third draft', { status: 'doing', priority: 'urgent', assignee: ALEX, due: addDays(today, -1), labels: ['deck'], commentCount: 0, description: 'Tighten the problem slide and add the pilot plan.' });
  task(raise, 'Build the investor list', { status: 'doing', priority: 'medium', assignee: SAM, due: addDays(today, 5) });
  task(raise, 'Financial model: 18 month runway', { status: 'todo', priority: 'high', assignee: ALEX, due: addDays(today, 6), labels: ['finance'] });
  task(raise, 'Accelerator application', { status: 'done', priority: 'medium', assignee: ALEX, due: addDays(today, -6) });

  task(product, 'Booking flow: confirm a class in two taps', { status: 'doing', priority: 'high', assignee: SAM, due: addDays(today, 2), labels: ['app'], createdBy: SAM });
  task(product, 'Push notification when a class is about to fill up', { status: 'todo', priority: 'medium', assignee: SAM, due: addDays(today, 7), labels: ['app'], createdBy: SAM });
  task(product, 'Backend: ledger entries for partial refunds', { status: 'review', priority: 'medium', assignee: SAM, due: addDays(today, 1), labels: ['backend'], createdBy: SAM });
  task(product, 'Fix time zones on class reminders', { status: 'done', priority: 'high', assignee: SAM, due: addDays(today, -3), labels: ['bug'], createdBy: SAM });
  task(product, 'Onboarding: invite members by link', { status: 'todo', priority: 'low', assignee: null, due: null, labels: ['app'] });

  add(`tasks/${tCard}/comments`, { text: 'Second provider came back: sandbox keys by Friday, no monthly minimum for the first year.', author: SAM, createdAt: now - 26 * hour });
  add(`tasks/${tCard}/comments`, { text: 'Good. @sam can you check whether they support weekly payouts?', author: ALEX, createdAt: now - 25 * hour });

  let docOrder = 0;
  const doc = (title, content, fields = {}) => {
    docOrder += 1000;
    return add('docs', { title, content, text: htmlToText(content), parentId: null, pinned: false, order: docOrder, createdBy: ALEX, createdAt: now - 20 * day, updatedBy: ALEX, updatedAt: now - 2 * day, ...fields });
  };
  const handbook = doc(
    'Company handbook',
    '<p>How we work, in one place. Keep it short and keep it current.</p><h2>What Northwind does</h2><p>Small fitness studios publish their classes, and members book and pay for them in the app.</p><h2>How we decide</h2><ul><li>Write the decision down in Decisions, with the date and who was there</li><li>If it can be undone cheaply, decide today</li><li>If it cannot, sleep on it once</li></ul><h2>Weekly rhythm</h2><ul data-type="todo"><li data-checked="true">Monday: weekly sync, 30 minutes</li><li data-checked="true">Wednesday: product review</li><li data-checked="false">Friday: write the investor update draft</li></ul>',
    { pinned: true },
  );
  doc(
    'Weekly sync notes',
    `<h2>${today}</h2><p>Attendees: Alex, Sam</p><h3>Updates</h3><ul><li>Payment provider shortlist is down to three</li><li>Booking flow is in review on the app side</li></ul><h3>Decisions</h3><ul><li>Pilot starts with ten studios from the waitlist</li></ul><h3>Next steps</h3><ul data-type="todo"><li data-checked="false">Alex: intro call with the second provider</li><li data-checked="false">Sam: ship partial refunds to staging</li></ul>`,
    { parentId: handbook, updatedBy: SAM, updatedAt: now - 3 * hour },
  );
  doc('Decisions', '<p>One line per decision, newest first.</p><ul><li>Studios are paid out weekly</li><li>Launch on iOS first, Android after the pilot</li></ul>', { parentId: handbook });
  doc(
    'Pilot plan',
    '<p>Goal: ten studios take at least twenty bookings each.</p><h2>Who</h2><p>Studios from the waitlist that run at least five classes a week.</p><h2>What we measure</h2><ul><li>Time from opening the app to a confirmed booking</li><li>Bookings completed without a manual fix</li><li>Whether members book a second class</li></ul>',
    { pinned: true, updatedAt: now - 1 * day },
  );
  doc('Investor pipeline', '<p>Who we have talked to, where it stands and the next step. Details live in the Fundraising project.</p>', { createdBy: SAM, updatedBy: SAM, updatedAt: now - 5 * day });

  const channel = (name, description, last) => add('channels', { type: 'channel', name, description, members: [], archived: false, createdBy: ALEX, createdAt: now - 28 * day, lastMessageAt: last.at, lastMessageBy: last.by, lastMessageText: last.text });
  const general = channel('general', 'Company-wide updates and day-to-day talk', { at: now - 12 * min, by: SAM, text: 'Staging is updated with the booking flow' });
  const fundraising = channel('fundraising', 'Investors, deck and the round', { at: now - 5 * hour, by: ALEX, text: 'Deck draft three is in Docs' });
  const productCh = channel('product', 'App, backend and bugs', { at: now - 2 * day, by: SAM, text: 'Reminder fix is live' });

  const msg = (channelId, author, text, ago, reactions = {}) => add(`channels/${channelId}/messages`, { text, author, createdAt: now - ago, editedAt: null, reactions });
  msg(general, ALEX, 'Morning. Two things today: privacy policy goes to counsel, and I am on a call with the second payment provider at 2.', 26 * hour);
  msg(general, SAM, 'Nice. I will have the booking flow on staging before then so you can show it.', 26 * hour - 4 * min, { '👍': [ALEX] });
  msg(general, ALEX, 'Call went well. No monthly minimum for the first year, sandbox keys by Friday.', 22 * hour, { '🎉': [SAM] });
  msg(general, SAM, 'That removes the biggest cost from the model.', 22 * hour - 2 * min);
  msg(general, ALEX, 'Can you look at the pilot plan doc when you get a minute? I want to send invites this week.', 3 * hour);
  msg(general, SAM, 'Read it. One note: measure whether a member books a second class, that is the real signal.', 2 * hour, { '✅': [ALEX] });
  msg(general, SAM, 'Staging is updated with the booking flow. @alex try a class in another time zone, the reminders are fixed.', 12 * min);
  msg(fundraising, ALEX, 'Deck draft three is in Docs. Problem slide is shorter and the pilot plan has its own slide now.', 5 * hour);
  msg(productCh, SAM, 'Reminder fix is live. Reminders now follow the time zone of the studio.', 2 * day);

  const dmId = `dm_${[ALEX, SAM].sort().join('__')}`;
  add('channels', { type: 'dm', name: '', description: '', members: [ALEX, SAM].sort(), archived: false, createdBy: SAM, createdAt: now - 20 * day, lastMessageAt: now - 50 * min, lastMessageBy: SAM, lastMessageText: 'Are you free at 4 to go over the model?' }, dmId);
  msg(dmId, SAM, 'Are you free at 4 to go over the model?', 50 * min);

  const event = (title, date, time, endTime, fields = {}) => add('events', { title, date, time, endTime, notes: '', attendees: [ALEX, SAM], createdBy: ALEX, createdAt: now - 6 * day, ...fields });
  event('Weekly sync', addDays(today, 0), '10:00', '10:30');
  event('Product review', addDays(today, 2), '14:00', '15:00');
  event('Intro call, second payment provider', addDays(today, 1), '11:30', '12:00', { attendees: [ALEX] });
  event('Investor update goes out', addDays(today, 4), null, null);
  event('Weekly sync', addDays(today, 7), '10:00', '10:30');
  event('Pilot kickoff', addDays(today, 12), '09:00', '10:00');

  const act = (actor, verb, kind, fields, ago) => add('activity', { actor, verb, kind, refId: '', title: '', snippet: '', to: [], subject: '', channelId: '', ...fields, createdAt: now - ago });
  act(SAM, 'mentioned', 'message', { refId: 'm', channelId: general, snippet: 'Staging is updated with the booking flow. @alex try a class in another time zone, the reminders are fixed.', to: [ALEX] }, 12 * min);
  act(SAM, 'commented', 'task', { refId: tCard, title: 'Shortlist payment providers', snippet: 'Second provider came back: sandbox keys by Friday, no monthly minimum for the first year.', to: [ALEX] }, 26 * hour);
  act(SAM, 'completed', 'task', { title: 'Fix time zones on class reminders' }, 2 * day);
  act(ALEX, 'created', 'doc', { title: 'Pilot plan' }, 3 * day);
  act(SAM, 'assigned', 'task', { title: 'Privacy policy review with counsel', subject: ALEX, to: [ALEX] }, 4 * day);
  act(ALEX, 'scheduled', 'event', { title: 'Pilot kickoff', snippet: 'in two weeks', to: [SAM] }, 6 * day);

  add('userState', { reads: { [general]: now - 1 * hour, [fundraising]: now, [productCh]: now, [dmId]: now - 2 * hour }, inboxReadAt: now - 20 * hour }, ALEX);

  await store.batch(ops);
}
