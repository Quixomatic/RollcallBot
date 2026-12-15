const { openDatabase } = require('./db-driver');
const path = require('path');
const fs = require('fs');

// ROLLCALL_DB_PATH points at another database file (used for tests).
const DB_PATH = process.env.ROLLCALL_DB_PATH || path.join(__dirname, '..', 'data', 'rollcall.db');
const DATA_DIR = path.dirname(DB_PATH);

let db;

function getDb() {
  if (!db) {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    db = openDatabase(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    initialize();
  }
  return db;
}

function initialize() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guild_settings (
      guild_id TEXT PRIMARY KEY,
      meetup_group_url TEXT,
      events_channel_id TEXT,
      rsvp_channel_id TEXT,
      comments_channel_id TEXT,
      reminders_channel_id TEXT,
      poll_interval_minutes INTEGER DEFAULT 10,
      event_horizon_days INTEGER DEFAULT 30,
      reminder_day_before INTEGER DEFAULT 1,
      reminder_hours_before TEXT DEFAULT '2',
      bot_meetup_name TEXT,
      rsvp_edit_threshold_minutes INTEGER DEFAULT 15,
      timezone TEXT DEFAULT 'America/New_York',
      enabled INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS meetup_credentials (
      guild_id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      password TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS events (
      event_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      title TEXT,
      url TEXT,
      date_time TEXT,
      location TEXT,
      description TEXT,
      rsvp_count INTEGER DEFAULT 0,
      waitlist_count INTEGER DEFAULT 0,
      is_cancelled INTEGER DEFAULT 0,
      first_seen_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (event_id, guild_id)
    );

    CREATE TABLE IF NOT EXISTS rsvps (
      event_id TEXT NOT NULL,
      member_name TEXT NOT NULL,
      member_url TEXT,
      rsvp_status TEXT,
      guests INTEGER DEFAULT 0,
      first_seen_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (event_id, member_name)
    );

    CREATE TABLE IF NOT EXISTS comments (
      comment_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      author_name TEXT,
      content TEXT,
      posted_at TEXT,
      likes INTEGER DEFAULT 0,
      parent_comment_id TEXT,
      first_seen_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (event_id, comment_id)
    );

    CREATE TABLE IF NOT EXISTS rsvp_messages (
      event_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (event_id, guild_id)
    );

    CREATE TABLE IF NOT EXISTS scrape_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT,
      scrape_type TEXT,
      status TEXT,
      error_message TEXT,
      duration_ms INTEGER,
      scraped_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sent_reminders (
      event_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      reminder_type TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (event_id, guild_id, reminder_type)
    );

    -- Small key/value store for bot-wide state that must survive restarts
    -- (e.g. "already alerted that the session died").
    CREATE TABLE IF NOT EXISTS bot_state (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Migrations for existing databases
  const guildCols = db.pragma('table_info(guild_settings)').map((c) => c.name);
  if (!guildCols.includes('rsvp_edit_threshold_minutes')) {
    db.exec('ALTER TABLE guild_settings ADD COLUMN rsvp_edit_threshold_minutes INTEGER DEFAULT 15');
  }
  if (!guildCols.includes('timezone')) {
    db.exec("ALTER TABLE guild_settings ADD COLUMN timezone TEXT DEFAULT 'America/New_York'");
  }

  // Migrations for comments table
  const commentCols = db.pragma('table_info(comments)').map((c) => c.name);
  if (!commentCols.includes('likes')) {
    db.exec('ALTER TABLE comments ADD COLUMN likes INTEGER DEFAULT 0');
  }
  if (!commentCols.includes('parent_comment_id')) {
    db.exec('ALTER TABLE comments ADD COLUMN parent_comment_id TEXT');
  }

  // v2 (GraphQL backend): Meetup's own IDs, stored alongside the existing keys.
  // Additive only — rows written by the browser backend simply leave them NULL.
  if (!commentCols.includes('meetup_comment_id')) {
    db.exec('ALTER TABLE comments ADD COLUMN meetup_comment_id TEXT');
  }
  const rsvpCols = db.pragma('table_info(rsvps)').map((c) => c.name);
  if (!rsvpCols.includes('member_id')) {
    db.exec('ALTER TABLE rsvps ADD COLUMN member_id TEXT');
  }

  // v2.0.3: alerts channel, capacity tracking, pinned state and the Discord
  // message each comment was posted in (so likes/pins can be edited in later).
  if (!guildCols.includes('alerts_channel_id')) {
    db.exec('ALTER TABLE guild_settings ADD COLUMN alerts_channel_id TEXT');
  }
  const eventCols = db.pragma('table_info(events)').map((c) => c.name);
  if (!eventCols.includes('max_tickets')) {
    db.exec('ALTER TABLE events ADD COLUMN max_tickets INTEGER');
  }
  if (!eventCols.includes('is_full')) {
    db.exec('ALTER TABLE events ADD COLUMN is_full INTEGER DEFAULT 0');
  }
  if (!commentCols.includes('is_pinned')) {
    db.exec('ALTER TABLE comments ADD COLUMN is_pinned INTEGER DEFAULT 0');
  }
  if (!commentCols.includes('discord_message_id')) {
    db.exec('ALTER TABLE comments ADD COLUMN discord_message_id TEXT');
  }
  if (!commentCols.includes('discord_channel_id')) {
    db.exec('ALTER TABLE comments ADD COLUMN discord_channel_id TEXT');
  }

  // v2.0.3: comment keys are unique per event, not globally. Before, the same
  // person posting the same text on two events collided on the primary key, so
  // the second copy was never stored and got re-posted on every poll. SQLite
  // can't change a primary key in place, so copy into the new shape (all rows
  // kept; the browser backend's inserts work unchanged).
  const commentPk = db.pragma('table_info(comments)').filter((c) => c.pk > 0).map((c) => c.name);
  if (commentPk.length === 1 && commentPk[0] === 'comment_id') {
    const cols = 'comment_id, event_id, author_name, content, posted_at, likes, parent_comment_id, first_seen_at, meetup_comment_id, is_pinned, discord_message_id, discord_channel_id';
    db.exec(`
      BEGIN;
      CREATE TABLE comments_v203 (
        comment_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        author_name TEXT,
        content TEXT,
        posted_at TEXT,
        likes INTEGER DEFAULT 0,
        parent_comment_id TEXT,
        first_seen_at TEXT DEFAULT (datetime('now')),
        meetup_comment_id TEXT,
        is_pinned INTEGER DEFAULT 0,
        discord_message_id TEXT,
        discord_channel_id TEXT,
        PRIMARY KEY (event_id, comment_id)
      );
      INSERT INTO comments_v203 (${cols}) SELECT ${cols} FROM comments;
      DROP TABLE comments;
      ALTER TABLE comments_v203 RENAME TO comments;
      COMMIT;
    `);
    console.log('[database] Migrated comments to per-event keys');
  }
}

const queries = {
  // Guild settings
  getGuildSettings: () => getDb().prepare(
    'SELECT * FROM guild_settings WHERE guild_id = ?'
  ),
  upsertGuildSettings: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id) VALUES (?)
    ON CONFLICT (guild_id) DO UPDATE SET updated_at = datetime('now')
  `),
  setMeetupGroupUrl: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, meetup_group_url) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      meetup_group_url = excluded.meetup_group_url,
      updated_at = datetime('now')
  `),
  setEventsChannel: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, events_channel_id) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      events_channel_id = excluded.events_channel_id,
      updated_at = datetime('now')
  `),
  setRsvpChannel: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, rsvp_channel_id) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      rsvp_channel_id = excluded.rsvp_channel_id,
      updated_at = datetime('now')
  `),
  setCommentsChannel: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, comments_channel_id) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      comments_channel_id = excluded.comments_channel_id,
      updated_at = datetime('now')
  `),
  setRemindersChannel: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, reminders_channel_id) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      reminders_channel_id = excluded.reminders_channel_id,
      updated_at = datetime('now')
  `),
  setPollInterval: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, poll_interval_minutes) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      poll_interval_minutes = excluded.poll_interval_minutes,
      updated_at = datetime('now')
  `),
  setEventHorizon: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, event_horizon_days) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      event_horizon_days = excluded.event_horizon_days,
      updated_at = datetime('now')
  `),
  setReminderDayBefore: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, reminder_day_before) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      reminder_day_before = excluded.reminder_day_before,
      updated_at = datetime('now')
  `),
  setReminderHoursBefore: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, reminder_hours_before) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      reminder_hours_before = excluded.reminder_hours_before,
      updated_at = datetime('now')
  `),
  setTimezone: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, timezone) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      timezone = excluded.timezone,
      updated_at = datetime('now')
  `),
  setRsvpEditThreshold: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, rsvp_edit_threshold_minutes) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      rsvp_edit_threshold_minutes = excluded.rsvp_edit_threshold_minutes,
      updated_at = datetime('now')
  `),
  setEnabled: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, enabled) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      enabled = excluded.enabled,
      updated_at = datetime('now')
  `),
  setBotMeetupName: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, bot_meetup_name) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      bot_meetup_name = excluded.bot_meetup_name,
      updated_at = datetime('now')
  `),
  setAlertsChannel: () => getDb().prepare(`
    INSERT INTO guild_settings (guild_id, alerts_channel_id) VALUES (?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      alerts_channel_id = excluded.alerts_channel_id,
      updated_at = datetime('now')
  `),
  getAllGuildSettings: () => getDb().prepare(
    'SELECT * FROM guild_settings'
  ),

  // Bot-wide key/value state
  getState: () => getDb().prepare('SELECT value FROM bot_state WHERE key = ?'),
  setState: () => getDb().prepare(`
    INSERT INTO bot_state (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `),

  // Meetup credentials
  getMeetupCredentials: () => getDb().prepare(
    'SELECT * FROM meetup_credentials WHERE guild_id = ?'
  ),
  setMeetupCredentials: () => getDb().prepare(`
    INSERT INTO meetup_credentials (guild_id, email, password) VALUES (?, ?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      email = excluded.email,
      password = excluded.password,
      updated_at = datetime('now')
  `),

  // Events
  getEvent: () => getDb().prepare(
    'SELECT * FROM events WHERE event_id = ?'
  ),
  getEventForGuild: () => getDb().prepare(
    'SELECT * FROM events WHERE event_id = ? AND guild_id = ?'
  ),
  getAllEventsForGuild: () => getDb().prepare(
    'SELECT * FROM events WHERE guild_id = ? ORDER BY date_time ASC'
  ),
  getScrapeLog: () => getDb().prepare(
    'SELECT * FROM scrape_log WHERE guild_id = ? ORDER BY id DESC LIMIT ?'
  ),
  getScrapeLogByType: () => getDb().prepare(
    'SELECT id, status, error_message, duration_ms, scraped_at FROM scrape_log WHERE guild_id = ? AND scrape_type = ? ORDER BY id DESC LIMIT ?'
  ),
  getScrapeUptime: () => getDb().prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS ok,
           AVG(CASE WHEN status = 'success' THEN duration_ms END) AS avg_ms
    FROM scrape_log
    WHERE guild_id = ? AND scrape_type = ? AND scraped_at >= datetime('now', ?)
  `),
  getEventsForGuild: () => getDb().prepare(
    'SELECT * FROM events WHERE guild_id = ? AND is_cancelled = 0 ORDER BY date_time ASC'
  ),
  getUpcomingEventsForGuild: () => getDb().prepare(`
    SELECT * FROM events
    WHERE guild_id = ? AND is_cancelled = 0 AND date_time > datetime('now', '-3 hours')
    ORDER BY date_time ASC
  `),
  upsertEvent: () => getDb().prepare(`
    INSERT INTO events (event_id, guild_id, title, url, date_time, location, description, rsvp_count, waitlist_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (event_id, guild_id) DO UPDATE SET
      title = excluded.title,
      url = excluded.url,
      date_time = excluded.date_time,
      location = excluded.location,
      description = excluded.description,
      rsvp_count = excluded.rsvp_count,
      waitlist_count = excluded.waitlist_count,
      -- An event only reaches this upsert because it was present in the scrape,
      -- so it is demonstrably live. Clearing the flag here gives a wrongly
      -- cancelled event a way back: without it, is_cancelled = 1 was permanent
      -- and the only recovery was wiping the database.
      is_cancelled = 0,
      updated_at = datetime('now')
  `),
  setEventCapacity: () => getDb().prepare(
    'UPDATE events SET max_tickets = ? WHERE event_id = ? AND guild_id = ?'
  ),
  setEventFull: () => getDb().prepare(
    'UPDATE events SET is_full = ? WHERE event_id = ? AND guild_id = ?'
  ),
  cancelEvent: () => getDb().prepare(`
    UPDATE events SET is_cancelled = 1, updated_at = datetime('now') WHERE event_id = ?
  `),
  deleteOldEvents: () => getDb().prepare(`
    DELETE FROM events WHERE date_time < datetime('now', '-7 days')
  `),

  // RSVPs
  getRsvpsForEvent: () => getDb().prepare(
    'SELECT * FROM rsvps WHERE event_id = ? ORDER BY rsvp_status, member_name'
  ),
  upsertRsvp: () => getDb().prepare(`
    INSERT INTO rsvps (event_id, member_name, member_url, rsvp_status, guests, member_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (event_id, member_name) DO UPDATE SET
      member_url = COALESCE(excluded.member_url, rsvps.member_url),
      rsvp_status = excluded.rsvp_status,
      guests = excluded.guests,
      member_id = COALESCE(excluded.member_id, rsvps.member_id),
      updated_at = datetime('now')
  `),
  deleteRsvp: () => getDb().prepare(
    'DELETE FROM rsvps WHERE event_id = ? AND member_name = ?'
  ),
  deleteRsvpsForEvent: () => getDb().prepare(
    'DELETE FROM rsvps WHERE event_id = ?'
  ),

  // Comments
  getCommentsForEvent: () => getDb().prepare(
    'SELECT * FROM comments WHERE event_id = ? ORDER BY posted_at ASC'
  ),
  insertComment: () => getDb().prepare(`
    INSERT OR IGNORE INTO comments (comment_id, event_id, author_name, content, posted_at, likes, parent_comment_id, meetup_comment_id, is_pinned)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  updateCommentMeta: () => getDb().prepare(
    'UPDATE comments SET likes = ?, is_pinned = ? WHERE comment_id = ? AND event_id = ?'
  ),
  setCommentMessage: () => getDb().prepare(
    'UPDATE comments SET discord_message_id = ?, discord_channel_id = ? WHERE comment_id = ? AND event_id = ?'
  ),
  getCommentsForMessage: () => getDb().prepare(
    'SELECT * FROM comments WHERE discord_message_id = ? ORDER BY rowid ASC'
  ),
  setCommentMeetupId: () => getDb().prepare(`
    UPDATE comments SET meetup_comment_id = ? WHERE comment_id = ? AND event_id = ? AND meetup_comment_id IS NULL
  `),

  // RSVP messages (for delete-and-repost)
  getRsvpMessage: () => getDb().prepare(
    'SELECT * FROM rsvp_messages WHERE event_id = ? AND guild_id = ?'
  ),
  upsertRsvpMessage: () => getDb().prepare(`
    INSERT INTO rsvp_messages (event_id, channel_id, message_id, guild_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (event_id, guild_id) DO UPDATE SET
      channel_id = excluded.channel_id,
      message_id = excluded.message_id,
      updated_at = datetime('now')
  `),

  // Scrape log
  insertScrapeLog: () => getDb().prepare(`
    INSERT INTO scrape_log (guild_id, scrape_type, status, error_message, duration_ms)
    VALUES (?, ?, ?, ?, ?)
  `),
  deleteOldScrapeLogs: () => getDb().prepare(
    "DELETE FROM scrape_log WHERE scraped_at < datetime('now', '-30 days')"
  ),
  getLastScrape: () => getDb().prepare(`
    SELECT * FROM scrape_log WHERE guild_id = ? ORDER BY scraped_at DESC LIMIT 1
  `),
  getRecentScrapes: () => getDb().prepare(`
    SELECT * FROM scrape_log WHERE guild_id = ? ORDER BY scraped_at DESC LIMIT 10
  `),

  // Sent reminders
  hasReminderBeenSent: () => getDb().prepare(
    'SELECT 1 FROM sent_reminders WHERE event_id = ? AND guild_id = ? AND reminder_type = ?'
  ),
  markReminderSent: () => getDb().prepare(`
    INSERT OR IGNORE INTO sent_reminders (event_id, guild_id, reminder_type) VALUES (?, ?, ?)
  `),
};

/**
 * Meetup replaced an event's ID (a series occurrence got its numeric ID).
 * Move everything stored under the old ID to the new one. If the event is
 * already stored under the new ID too, that copy wins and the old one is
 * merged into it: reminders and comments already sent stay marked as sent.
 */
function renameEvent(oldId, newId, newUrl) {
  const d = getDb();
  const run = (sql, ...args) => d.prepare(sql).run(...args);
  d.exec('BEGIN');
  try {
    run('UPDATE OR IGNORE events SET event_id = ?, url = ? WHERE event_id = ?', newId, newUrl, oldId);
    // RSVPs are one snapshot, so never mix two: keep the new ID's if it has any.
    const hasRsvps = d.prepare('SELECT 1 FROM rsvps WHERE event_id = ? LIMIT 1').get(newId);
    if (!hasRsvps) run('UPDATE OR IGNORE rsvps SET event_id = ? WHERE event_id = ?', newId, oldId);
    for (const table of ['comments', 'rsvp_messages', 'sent_reminders']) {
      run(`UPDATE OR IGNORE ${table} SET event_id = ? WHERE event_id = ?`, newId, oldId);
    }
    // Whatever is left collided with a row already stored under the new ID.
    for (const table of ['events', 'rsvps', 'comments', 'rsvp_messages', 'sent_reminders']) {
      run(`DELETE FROM ${table} WHERE event_id = ?`, oldId);
    }
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
  console.log(`[database] Event ${oldId} is now ${newId} on Meetup — stored data moved`);
}

module.exports = { getDb, queries, renameEvent };
