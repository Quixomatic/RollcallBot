/**
 * Meetup event IDs come in two forms:
 *   317586471      a regular event
 *   rfbccvyjcqbtb  an occurrence of a recurring series that is still far out
 * As an occurrence gets close Meetup gives it a numeric ID. The series ID
 * keeps resolving to the same event, but everything then reports the new one
 * (see renameEvent in database.js).
 *
 * The length check keeps site pages like /events/calendar from matching.
 */
function parseEventId(url) {
  return String(url || '').match(/\/events\/(\d+|[a-z0-9]{10,})(?=[/?#]|$)/i)?.[1] || null;
}

const isSeriesId = (id) => !/^\d+$/.test(String(id));

module.exports = { parseEventId, isSeriesId };
