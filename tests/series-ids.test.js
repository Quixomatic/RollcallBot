// Recurring events start with a series ID (rfbccvyjcqbtb) that Meetup replaces
// with a numeric one as the date approaches. The bot must be able to poll both
// and follow the change without losing, duplicating or re-posting anything.
const { setupEnv, GROUP_URL, makeEvent, rsvp, comment, fakeBackend, inHours } = require('./helpers');
setupEnv();

const test = require('node:test');
const assert = require('node:assert/strict');
const { queries, getDb } = require('../src/database');
const { setBackendForTests } = require('../src/services/backend');
const { detectEventChanges } = require('../src/services/meetup-events');
const { parseEventId } = require('../src/utils/event-id');
const poller = require('../src/services/poller');
const { createFakeClient } = require('../src/dev/fake-discord');

const GUILD = 'dev-guild';
const SERIES = 'rfbccvyjcqbtb';
const NUMERIC = '317586471';
const outbox = [];
const discord = createFakeClient({ guildId: GUILD, outbox, log: false });
const world = { self: { id: 'bot', name: 'Eventer' }, events: [], rsvps: {}, comments: {}, aliases: {} };
setBackendForTests(fakeBackend(world));

queries.setMeetupGroupUrl().run(GUILD, GROUP_URL);
queries.setMeetupCredentials().run(GUILD, 'x@example.com', 'x');
queries.setEventsChannel().run(GUILD, '100');
queries.setRsvpChannel().run(GUILD, '101');
queries.setCommentsChannel().run(GUILD, '102');
queries.setRemindersChannel().run(GUILD, '103');
queries.setReminderDayBefore().run(GUILD, 1);
queries.setReminderHoursBefore().run(GUILD, '');

const poll = () => poller.pollGuild(discord, GUILD, queries.getGuildSettings().get(GUILD));
const take = () => outbox.splice(0);
const upcomingIds = () => queries.getUpcomingEventsForGuild().all(GUILD).map((e) => e.event_id);

/** Start over with tonight's event stored and polled under its series ID. */
async function startWithSeriesEvent() {
  for (const t of ['events', 'rsvps', 'comments', 'rsvp_messages', 'sent_reminders']) getDb().exec(`DELETE FROM ${t}`);
  world.aliases = {};
  world.events = [makeEvent(SERIES, { title: 'Tuesday RPS', date_time: inHours(5) })];
  world.rsvps = { [SERIES]: [rsvp('Ann'), rsvp('Bob')] };
  world.comments = { [SERIES]: [comment('Chip F.', 'Which field?', { id: 'c1' })] };
  await poll();
  return take();
}

/** Meetup gives the event its numeric ID; the series ID still resolves to it. */
function meetupAssignsNumericId() {
  world.events = [makeEvent(NUMERIC, { title: 'Tuesday RPS', date_time: world.events[0].date_time })];
  world.rsvps = { [NUMERIC]: world.rsvps[SERIES] };
  world.comments = { [NUMERIC]: world.comments[SERIES] };
  world.aliases = { [SERIES]: NUMERIC };
}

test('parseEventId reads both kinds of ID, and not other event pages', () => {
  const at = (p) => parseEventId(`https://www.meetup.com/g/events/${p}`);
  assert.equal(at('317586471/'), '317586471');
  assert.equal(at('317586471/attendees/'), '317586471');
  assert.equal(at(`${SERIES}/`), SERIES);
  assert.equal(at(`${SERIES}?eventOrigin=x`), SERIES);
  for (const page of ['', 'calendar/', 'past/', '?type=upcoming']) assert.equal(at(page), null, page);
});

test('an event with a series ID is polled like any other', async () => {
  const out = await startWithSeriesEvent();
  assert.deepEqual(out.map((m) => m.channel).sort(), ['comments', 'reminders', 'rsvps']);
  assert.equal(queries.getRsvpsForEvent().all(SERIES).length, 2);
});

test('when the ID changes, stored data follows and nothing is posted again', async () => {
  await startWithSeriesEvent();
  meetupAssignsNumericId();
  await poll();
  assert.deepEqual(take(), []);
  assert.deepEqual(upcomingIds(), [NUMERIC]);
  assert.match(queries.getEventForGuild().get(NUMERIC, GUILD).url, new RegExp(NUMERIC));
  assert.equal(queries.getRsvpsForEvent().all(NUMERIC).length, 2);
  assert.equal(queries.getCommentsForEvent().all(NUMERIC).length, 1);
  assert.equal(queries.getRsvpsForEvent().all(SERIES).length, 0);
});

test('a database already holding both copies is merged into one', async () => {
  await startWithSeriesEvent();
  meetupAssignsNumericId();
  // What 2.0.5 left behind: the new ID stored next to the stale one.
  const e = world.events[0];
  queries.upsertEvent().run(NUMERIC, GUILD, e.title, e.url, e.date_time, e.location, null, 0, 0);
  assert.equal(upcomingIds().length, 2);
  await poll();
  assert.deepEqual(upcomingIds(), [NUMERIC]);
  assert.deepEqual(take(), [], 'no second reminder, RSVP summary or comment post');
});

test('rescanning by the old ID follows the change too', async () => {
  await startWithSeriesEvent();
  meetupAssignsNumericId();
  const summary = await poller.pollEventNow(discord, GUILD, SERIES);
  assert.deepEqual(summary.errors, []);
  assert.equal(summary.eventId, NUMERIC);
  assert.deepEqual(upcomingIds(), [NUMERIC]);
});

test('a cancellation that arrives with the ID change is announced once', async () => {
  await startWithSeriesEvent();
  meetupAssignsNumericId();
  world.events[0].status = 'CANCELLED';
  await poll();
  await poll();
  assert.deepEqual(take().map((m) => m.embeds[0].title), ['Event Cancelled: Tuesday RPS']);
});

test('the browser backend does not report unlisted series events as cancelled', async () => {
  await startWithSeriesEvent();
  const { cancelledEvents } = detectEventChanges([makeEvent(1, { guild_id: GUILD })], GUILD);
  assert.deepEqual(cancelledEvents, []);
});
