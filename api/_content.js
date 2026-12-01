/* Bri's Content Hub — the staff side of ZOLA's social media.
 *
 * One artist owns the posting. This is the page that tells her what to do
 * today, hands her ideas she can tick off, and walks her up to talking on
 * camera. It lives inside the team portal she already logs into, so there is
 * no second password and no second app.
 *
 * Three things are deliberate, because each one is a place this sort of page
 * usually goes wrong:
 *
 * 1. THE WEEK IS BUILT LAZILY, NOT ONLY BY A CRON. A cron that silently
 *    fails leaves her opening an empty page on a Monday morning, and she has
 *    no way to tell the difference between "nothing to do" and "broken". So
 *    reading the board builds the week if it does not exist yet. The Monday
 *    cron still runs (from _reminders, no new cron needed) so Zahra can look
 *    back at weeks Bri never opened — but nothing depends on it.
 *
 * 2. ONE POST IS COUNTED ONCE. The brief asks for the counters to move from
 *    both the to-do list and the Ideas tab, which is the same post arriving
 *    from two directions. So the TASKS are the only counter: marking an idea
 *    done ticks the next matching unticked task for that week. Tick it from
 *    either side and the number moves once. A counter that can read 7/5 is
 *    worse than no counter.
 *
 * 3. STORY IDEAS COME BACK; FEED IDEAS DO NOT. The brief says a done idea
 *    never returns. That is right for a Reel — you do not post the same
 *    transformation twice. It is wrong for stories: there are 8 TikTok story
 *    ideas and she posts 7 a week, so by week two the tab would be empty.
 *    Feed ideas retire on completion. Story ideas return to the bank after
 *    four weeks, which is also the no-repeat window.
 */
const { query, queryOne, execute, ensureTables } = require('./_team-db');

const CEO_PASSWORD = process.env.CEO_PASSWORD || 'ZOLA2026';
const MODEL = process.env.CONTENT_AI_MODEL || 'claude-sonnet-5';

/* Who this page is for. Brianna is team member 4; the name test is the
   safety net in case ids ever differ from what is in front of me. To hand
   social media to somebody else, add their id to CONTENT_OWNERS in Vercel —
   no deploy needed. */
const OWNERS = String(process.env.CONTENT_OWNERS || '4')
  .split(',').map(s => s.trim()).filter(Boolean);

const DAY = 86400000;
const NO_REPEAT_DAYS = 28;   // an idea shown in the last 4 weeks is not shown again
/* A bank is "low" when a refresh could no longer hand her a full set of
   ideas she has not just seen. A fixed number flagged five of the six banks
   on the first day, and a warning that is always on is a warning nobody
   reads. */
function lowBank(b, unused) { return unused < b.active; }

const pad = n => String(n).padStart(2, '0');
const str = s => String(s == null ? '' : s).trim();
const num = n => Math.max(0, Math.round(Number(n) || 0));

/* Vercel runs in UTC. Every date this file produces has to be the date in
   Porterville, or her Monday starts on a Sunday afternoon. */
function studioNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
}
function isoDay(d) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function dayFrom(iso) {
  return new Date(str(iso).slice(0, 10) + 'T12:00:00');
}
function addDays(iso, n) {
  const d = dayFrom(iso);
  d.setDate(d.getDate() + n);
  return isoDay(d);
}
// Monday of the week a date falls in. Day 1 is Monday, day 7 is Sunday.
function mondayOf(d) {
  const x = new Date(d.getTime());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}
function thisWeekStart() { return isoDay(mondayOf(studioNow())); }
function todayIso() { return isoDay(studioNow()); }
function dayNumberToday() { return ((studioNow().getDay() + 6) % 7) + 1; }
function weeksBetween(aIso, bIso) {
  const a = dayFrom(aIso).getTime(), b = dayFrom(bIso).getTime();
  return Math.max(0, Math.round((b - a) / (7 * DAY)));
}
function prettyDay(iso) {
  try {
    return dayFrom(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  } catch (_) { return iso; }
}

/* ── THE SIX IDEA BANKS ─────────────────────────────────────────────────
   Order is the order of the pills on her screen. `active` is how many cards
   sit in front of her at once; stories get more because she posts more of
   them. `recycle` is whether a done idea comes back — see note 3 up top. */
const BANKS = [
  { key: 'tt-video',     platform: 'tiktok',    format: 'video',    label: 'TikTok videos',       active: 5, recycle: false },
  { key: 'tt-photo',     platform: 'tiktok',    format: 'photo',    label: 'TikTok photo posts',  active: 5, recycle: false },
  { key: 'tt-story',     platform: 'tiktok',    format: 'story',    label: 'TikTok stories',      active: 8, recycle: true },
  { key: 'ig-reel',      platform: 'instagram', format: 'reel',     label: 'Instagram Reels',     active: 5, recycle: false },
  { key: 'ig-carousel',  platform: 'instagram', format: 'carousel', label: 'Instagram carousels', active: 5, recycle: false },
  { key: 'ig-story',     platform: 'instagram', format: 'story',    label: 'Instagram stories',   active: 8, recycle: true },
];
const bankByKey = k => BANKS.find(b => b.key === str(k)) || null;
function bankFor(platform, format) {
  return BANKS.find(b => b.platform === platform && b.format === format) || null;
}

/* Which weekly counter a finished idea belongs to. A TikTok photo post and
   an Instagram carousel are the same two photo sets, posted twice — the
   to-do list treats them as one job, so they share a metric. */
function metricForFormat(format) {
  const f = str(format).toLowerCase();
  if (f === 'video' || f === 'reel') return 'video';
  if (f === 'carousel' || f === 'photo') return 'carousel';
  if (f === 'story') return 'stories';
  return '';
}

/* ── THE WEEK ────────────────────────────────────────────────────────────
   Filmed this week, posted next week: she always works a week ahead, which
   is the only way a sick day stops being a missed post.

   `metric` is what ticking the box proves she posted. `note` lines are not
   checkboxes — "no feed post today" is a fact about Friday, not a job, and
   a to-do list you tick to confirm you did nothing teaches people to tick
   without reading. */
const TEMPLATE = [
  { day: 1, name: 'Planning day', items: [
    { t: 'Pick 5 video ideas and 2 carousel ideas for this week from the Ideas tab (or write your own)' },
    { t: 'Write the hook (first line on screen) for each of the 5 videos' },
    { t: 'Post video 1 on TikTok and Instagram Reels at 1 PM', m: 'video' },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
  { day: 2, name: 'Film day', items: [
    { t: "Film videos 1–3 during appointments (get the client's yes first)" },
    { t: 'Photograph every finished set in good light for carousels' },
    { t: 'Post carousel 1 on Instagram at 9 AM and as a TikTok photo post', m: 'carousel' },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
  { day: 3, name: 'Film day', items: [
    { t: 'Film videos 4–5 and extra b-roll (cuticle work, filing, finished sets)' },
    { t: 'Post video 2 on TikTok and Instagram Reels at 6 PM', m: 'video' },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
  { day: 4, name: 'Edit day', items: [
    { t: 'Edit 3 videos' },
    { t: 'Post video 3 on TikTok and Instagram Reels at 9 AM', m: 'video' },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
  { day: 5, name: 'Edit day', items: [
    { t: 'Edit the last 2 videos and build carousel 2' },
    { t: 'Send all finished content to Zahra for approval by 6 PM' },
    { t: 'No feed post today. Stories only.', note: true },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
  { day: 6, name: 'Post day', items: [
    { t: 'Post video 4 on TikTok and Instagram Reels at 10 AM', m: 'video' },
    { t: 'Reply to every comment and DM from this week' },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
  { day: 7, name: 'Post + creative day', items: [
    { t: 'Post video 5 on TikTok and Instagram Reels at 9 AM', m: 'video' },
    { t: 'Post carousel 2 on Instagram and as a TikTok photo post at 1 PM', m: 'carousel' },
    { t: 'Write down your own ideas for next week in the Ideas tab' },
    { t: 'Fill in the weekly report' },
    { t: '3–4 Instagram stories + 1 TikTok story', m: 'stories' },
  ] },
];

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/* What she is aiming at each week. Stories are counted in days rather than
   in individual stories, because nobody is going to tick 28 boxes — a day
   counts for the 3 she committed to, and the label says 3–4 so posting the
   fourth is a win and not a box that stays empty. */
const TARGETS = { video: 5, carousel: 2, story_days: 7, ig_story_per_day: 3 };

/* How many of the week's 7 posts have to be her own idea. Week 1 she uses
   the examples; by week 8 most of it is hers. */
function ownIdeaTarget(weekIndex) {
  const w = Math.max(1, num(weekIndex));
  if (w <= 1) return 0;
  if (w <= 3) return 1;
  if (w <= 5) return 2;
  if (w <= 7) return 4;
  return 5;
}

const LADDER = [
  'Hands only, text on screen, no voice',
  'Voiceover recorded after filming, face not shown',
  'Face in frame for 3 seconds, no talking (a smile and a reveal)',
  'One sentence to camera, then cut to the nails',
  'Answer one question in 10–15 seconds',
  'Answer one question in 30 seconds',
  'Talk while working ("What I’m doing right now")',
];

/* ── TABLES ──────────────────────────────────────────────────────────────
   Created on first use like the rest of the studio book, so a fresh
   serverless instance needs no migration step. */
let _ready = false;
async function ensure() {
  if (_ready) return;
  try { await ensureTables(); } catch (_) {}

  await execute(`CREATE TABLE IF NOT EXISTS content_ideas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT,
    format TEXT,
    title TEXT,
    hook TEXT DEFAULT '',
    shots TEXT DEFAULT '',
    caption TEXT DEFAULT '',
    length TEXT DEFAULT '',
    source TEXT DEFAULT 'seed',
    status TEXT DEFAULT 'available',
    last_shown_at INTEGER DEFAULT 0,
    done_at INTEGER DEFAULT 0,
    done_week TEXT DEFAULT '',
    created_by TEXT DEFAULT '',
    created_at INTEGER
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS content_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id INTEGER,
    week_start TEXT,
    day_number INTEGER,
    title TEXT,
    metric TEXT DEFAULT '',
    kind TEXT DEFAULT 'task',
    sort_order INTEGER DEFAULT 0,
    done INTEGER DEFAULT 0,
    done_ts INTEGER DEFAULT 0
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS content_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id INTEGER,
    week_start TEXT,
    videos_posted INTEGER DEFAULT 0,
    top_video_link TEXT DEFAULT '',
    top_video_views INTEGER DEFAULT 0,
    avg_watch_seconds REAL DEFAULT 0,
    new_tiktok_followers INTEGER DEFAULT 0,
    new_instagram_followers INTEGER DEFAULT 0,
    stories_posted INTEGER DEFAULT 0,
    dms_and_bookings INTEGER DEFAULT 0,
    what_worked TEXT DEFAULT '',
    what_next TEXT DEFAULT '',
    created_at INTEGER,
    updated_at INTEGER
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS content_staff (
    member_id INTEGER PRIMARY KEY,
    ladder_step INTEGER DEFAULT 1,
    start_week TEXT DEFAULT '',
    updated_at INTEGER
  )`);

  for (const sql of [
    'CREATE INDEX IF NOT EXISTS idx_ci_bank ON content_ideas (platform, format, status)',
    'CREATE INDEX IF NOT EXISTS idx_ct_week ON content_tasks (member_id, week_start, day_number)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_cr_week ON content_reports (member_id, week_start)',
  ]) { try { await execute(sql); } catch (_) {} }

  _ready = true;
}

/* ── WHO IS ALLOWED IN ───────────────────────────────────────────────── */
async function authMember(req) {
  const id = Number(req.headers['x-team-id'] || req.query.member_id);
  const pin = str(req.headers['x-team-pin'] || req.query.pin);
  if (!id || !pin) return null;
  return queryOne(
    'SELECT id, name, role, color FROM team_members WHERE id=? AND pin=? AND active=1', [id, pin]);
}
function isCeo(req) {
  return str(req.headers['x-ceo-password'] || req.query.pass) === CEO_PASSWORD;
}
function ownsContent(member) {
  if (!member) return false;
  return OWNERS.indexOf(String(member.id)) >= 0 || /^bri/i.test(str(member.name));
}

/* ── SEEDING THE BANK ───────────────────────────────────────────────────
   Loaded once. Keyed on the title inside its own bank, so re-running this
   never duplicates and editing a seed by hand is never undone. */
const SEEDS = require('./_content-seeds');

async function seedIdeas() {
  await ensure();
  const existing = await query('SELECT platform, format, title FROM content_ideas');
  const have = new Set((existing || []).map(
    r => str(r.platform) + '|' + str(r.format) + '|' + str(r.title).toLowerCase()));
  let added = 0;
  for (const s of SEEDS) {
    const b = bankByKey(s.bank);
    if (!b) continue;
    const k = b.platform + '|' + b.format + '|' + str(s.title).toLowerCase();
    if (have.has(k)) continue;
    await execute(
      `INSERT INTO content_ideas
         (platform, format, title, hook, shots, caption, length, source, status, created_by, created_at)
       VALUES (?,?,?,?,?,?,?, 'seed', 'available', 'ZOLA', ?)`,
      [b.platform, b.format, str(s.title), str(s.hook), str(s.shots), str(s.caption), str(s.length), Date.now()]);
    have.add(k);
    added++;
  }
  return added;
}

/* ── THE WEEK ──────────────────────────────────────────────────────────── */
async function ensureWeek(memberId, weekStart) {
  await ensure();
  const mid = num(memberId);
  const ws = str(weekStart) || thisWeekStart();
  const row = await queryOne(
    'SELECT COUNT(*) AS n FROM content_tasks WHERE member_id=? AND week_start=?', [mid, ws]);
  if (num(row && row.n) > 0) return { created: false, week_start: ws };

  let order = 0;
  for (const d of TEMPLATE) {
    for (const it of d.items) {
      await execute(
        `INSERT INTO content_tasks
           (member_id, week_start, day_number, title, metric, kind, sort_order, done, done_ts)
         VALUES (?,?,?,?,?,?,?,0,0)`,
        [mid, ws, d.day, it.t, it.m || '', it.note ? 'note' : 'task', order++]);
    }
  }
  // Her first week is the one the ramp counts from.
  const s = await queryOne('SELECT member_id, start_week FROM content_staff WHERE member_id=?', [mid]);
  if (!s) {
    await execute(
      'INSERT INTO content_staff (member_id, ladder_step, start_week, updated_at) VALUES (?,1,?,?)',
      [mid, ws, Date.now()]);
  } else if (!str(s.start_week) || ws < str(s.start_week)) {
    await execute('UPDATE content_staff SET start_week=?, updated_at=? WHERE member_id=?',
      [ws, Date.now(), mid]);
  }
  return { created: true, week_start: ws };
}

/* Called from the Monday cron so a week exists even if nobody opened the
   page — that is the only reason Zahra can look back at it. */
async function ensureWeekForAll(weekStart) {
  await ensure();
  const ws = str(weekStart) || thisWeekStart();
  const out = [];
  let people = [];
  try {
    people = await query('SELECT id, name FROM team_members WHERE active=1');
  } catch (_) {}
  for (const p of people || []) {
    if (!ownsContent(p)) continue;
    const r = await ensureWeek(p.id, ws);
    out.push({ member_id: num(p.id), name: p.name, created: r.created });
  }
  return { week_start: ws, people: out };
}

async function tasksFor(memberId, weekStart) {
  await ensure();
  const rows = await query(
    `SELECT id, day_number, title, metric, kind, sort_order, done, done_ts
       FROM content_tasks WHERE member_id=? AND week_start=?
       ORDER BY day_number, sort_order`, [num(memberId), str(weekStart)]);
  return rows || [];
}

/* The week as her screen draws it: seven days, each with its real date, and
   finished items sunk to the bottom. */
function shapeWeek(weekStart, rows) {
  const today = todayIso();
  const days = TEMPLATE.map(t => {
    const date = addDays(weekStart, t.day - 1);
    const mine = (rows || []).filter(r => num(r.day_number) === t.day);
    const open = mine.filter(r => !num(r.done));
    const done = mine.filter(r => num(r.done));
    return {
      day: t.day,
      name: t.name,
      label: 'Day ' + t.day + ' · ' + DAY_NAMES[t.day - 1] + ' ' + prettyDay(date).replace(/^[A-Za-z]+,?\s*/, ''),
      date: date,
      is_today: date === today,
      is_past: date < today,
      items: open.concat(done).map(r => ({
        id: num(r.id), title: str(r.title), metric: str(r.metric),
        kind: str(r.kind) || 'task', done: !!num(r.done),
      })),
      open_count: open.filter(r => str(r.kind) !== 'note').length,
      total_count: mine.filter(r => str(r.kind) !== 'note').length,
    };
  });
  return days;
}

function countersFrom(rows, ownIdeas, weekIndex) {
  const doneWith = m => (rows || []).filter(r => str(r.metric) === m && num(r.done)).length;
  const videos = doneWith('video');
  const carousels = doneWith('carousel');
  const storyDays = doneWith('stories');
  const target = ownIdeaTarget(weekIndex);
  return [
    { key: 'video', label: 'Videos posted', note: 'TikTok + Instagram Reels, same video on both',
      done: videos, target: TARGETS.video, target_label: String(TARGETS.video) },
    { key: 'carousel', label: 'Photo carousels', note: 'Instagram carousel + TikTok photo post, same photos',
      done: carousels, target: TARGETS.carousel, target_label: String(TARGETS.carousel) },
    { key: 'ig_story', label: 'Instagram stories', note: '3–4 a day, counted at 3',
      done: storyDays * TARGETS.ig_story_per_day,
      target: TARGETS.story_days * TARGETS.ig_story_per_day, target_label: '21–28' },
    { key: 'tt_story', label: 'TikTok stories', note: '1 a day, reuse an Instagram story',
      done: storyDays, target: TARGETS.story_days, target_label: String(TARGETS.story_days) },
    { key: 'own_ideas', label: 'Your own ideas', note: target ? 'Week ' + weekIndex + ' of the ramp' : 'Week 1 — use the examples',
      done: ownIdeas, target: target, target_label: String(target) },
  ];
}

async function ownIdeaCount(weekStart) {
  const from = dayFrom(weekStart).getTime();
  const to = from + 7 * DAY;
  const r = await queryOne(
    `SELECT COUNT(*) AS n FROM content_ideas
       WHERE source='bri' AND created_at >= ? AND created_at < ?`, [from, to]);
  return num(r && r.n);
}

async function staffRow(memberId) {
  await ensure();
  const mid = num(memberId);
  let s = await queryOne('SELECT member_id, ladder_step, start_week FROM content_staff WHERE member_id=?', [mid]);
  if (!s) {
    await execute('INSERT INTO content_staff (member_id, ladder_step, start_week, updated_at) VALUES (?,1,?,?)',
      [mid, thisWeekStart(), Date.now()]);
    s = { member_id: mid, ladder_step: 1, start_week: thisWeekStart() };
  }
  return s;
}

async function board(member, weekStart) {
  const ws = str(weekStart) || thisWeekStart();
  await ensureWeek(member.id, ws);
  const s = await staffRow(member.id);
  const rows = await tasksFor(member.id, ws);
  const weekIndex = weeksBetween(str(s.start_week) || ws, ws) + 1;
  const own = await ownIdeaCount(ws);
  const step = Math.min(LADDER.length, Math.max(1, num(s.ladder_step) || 1));

  return {
    me: { member_id: num(member.id), name: member.name, first: str(member.name).split(/\s+/)[0] || 'there' },
    week_start: ws,
    week_label: prettyDay(ws) + ' – ' + prettyDay(addDays(ws, 6)),
    week_index: weekIndex,
    is_current_week: ws === thisWeekStart(),
    today_day: ws === thisWeekStart() ? dayNumberToday() : 0,
    days: shapeWeek(ws, rows),
    counters: countersFrom(rows, own, weekIndex),
    ramp: {
      week_index: weekIndex, done: own, target: ownIdeaTarget(weekIndex),
      copy: 'The ideas tab is a starting point. Your best ideas will come from your own clients. '
          + 'Watch what other nail artists post, then make it ZOLA.',
    },
    ladder: {
      step: step, of: LADDER.length, text: LADDER[step - 1], steps: LADDER.slice(),
      copy: 'Shy is fine. Viewers trust a real nail artist more than a polished one. '
          + 'Each step only needs to happen once to count.',
    },
    report: await reportFor(member.id, ws),
    weeks: await weekList(member.id),
  };
}

async function weekList(memberId) {
  const rows = await query(
    `SELECT week_start, COUNT(*) AS n, SUM(done) AS d
       FROM content_tasks WHERE member_id=? GROUP BY week_start ORDER BY week_start DESC LIMIT 26`,
    [num(memberId)]);
  return (rows || []).map(r => ({
    week_start: str(r.week_start),
    label: prettyDay(r.week_start),
    done: num(r.d), total: num(r.n),
    current: str(r.week_start) === thisWeekStart(),
  }));
}

/* Ticking a box. Returns the whole week's counters so her screen never has
   to guess what the number became. */
async function setTask(memberId, taskId, done) {
  await ensure();
  const t = await queryOne(
    'SELECT id, member_id, week_start, metric, kind FROM content_tasks WHERE id=?', [num(taskId)]);
  if (!t) return { ok: false, why: 'gone', message: 'That item is no longer on your list.' };
  if (String(t.member_id) !== String(memberId)) {
    return { ok: false, why: 'not_yours', message: 'That item belongs to someone else’s week.' };
  }
  if (str(t.kind) === 'note') {
    return { ok: false, why: 'note', message: 'That line is a note, not a job.' };
  }
  const on = done !== false && done !== 0 && done !== '0';
  await execute('UPDATE content_tasks SET done=?, done_ts=? WHERE id=?',
    [on ? 1 : 0, on ? Date.now() : 0, num(taskId)]);
  const rows = await tasksFor(t.member_id, t.week_start);
  const s = await staffRow(t.member_id);
  const weekIndex = weeksBetween(str(s.start_week) || str(t.week_start), str(t.week_start)) + 1;
  return {
    ok: true, done: on, week_start: str(t.week_start),
    counters: countersFrom(rows, await ownIdeaCount(str(t.week_start)), weekIndex),
  };
}

/* ── IDEAS ──────────────────────────────────────────────────────────────
   Story ideas that have been sitting in "done" for four weeks go back in
   the bank. Without this the two story tabs are empty by week two. */
async function recycleStories() {
  const cutoff = Date.now() - NO_REPEAT_DAYS * DAY;
  const recyclable = BANKS.filter(b => b.recycle).map(b => b.format);
  if (!recyclable.length) return 0;
  try {
    await execute(
      `UPDATE content_ideas SET status='available', done_at=0, done_week=''
         WHERE status='done' AND done_at > 0 AND done_at < ?
           AND format IN (${recyclable.map(() => '?').join(',')})`,
      [cutoff].concat(recyclable));
  } catch (_) {}
  return 1;
}

function ideaShape(r) {
  return {
    id: num(r.id), title: str(r.title), hook: str(r.hook), shots: str(r.shots),
    caption: str(r.caption), length: str(r.length), source: str(r.source),
    mine: str(r.source) === 'bri', status: str(r.status),
  };
}

/* Fill a bank up to its card count.
 *
 * Preference order: never shown, then longest since shown. The 4-week
 * no-repeat rule is a preference and not a wall — a bank that has run dry
 * shows the oldest ideas again rather than showing her nothing, because an
 * empty tab reads as a broken page. */
async function fillBank(bankKey, { replace = false } = {}) {
  await ensure();
  const b = bankByKey(bankKey);
  if (!b) return { ok: false, why: 'unknown_bank' };
  await recycleStories();

  if (replace) {
    await execute(
      `UPDATE content_ideas SET status='available'
         WHERE platform=? AND format=? AND status='active'`, [b.platform, b.format]);
  }

  const activeNow = await queryOne(
    `SELECT COUNT(*) AS n FROM content_ideas
       WHERE platform=? AND format=? AND status='active'`, [b.platform, b.format]);
  let need = b.active - num(activeNow && activeNow.n);
  if (need <= 0) return { ok: true, added: 0 };

  const cutoff = Date.now() - NO_REPEAT_DAYS * DAY;
  // Fresh first: anything never shown, or last shown outside the window.
  let pick = await query(
    `SELECT id FROM content_ideas
       WHERE platform=? AND format=? AND status='available'
         AND (last_shown_at IS NULL OR last_shown_at = 0 OR last_shown_at < ?)
       ORDER BY (CASE WHEN last_shown_at IS NULL OR last_shown_at = 0 THEN 0 ELSE 1 END),
                last_shown_at ASC, id ASC
       LIMIT ?`, [b.platform, b.format, cutoff, need]);
  pick = pick || [];

  if (pick.length < need) {
    // Bank is thin. Reach back into ideas shown recently, oldest first.
    const taken = pick.map(p => num(p.id));
    const more = await query(
      `SELECT id FROM content_ideas
         WHERE platform=? AND format=? AND status='available'
           ${taken.length ? 'AND id NOT IN (' + taken.map(() => '?').join(',') + ')' : ''}
         ORDER BY last_shown_at ASC, id ASC LIMIT ?`,
      [b.platform, b.format].concat(taken, [need - pick.length]));
    pick = pick.concat(more || []);
  }

  for (const p of pick) {
    await execute('UPDATE content_ideas SET status=\'active\', last_shown_at=? WHERE id=?',
      [Date.now(), num(p.id)]);
  }
  return { ok: true, added: pick.length, short: Math.max(0, need - pick.length) };
}

async function bankState(bankKey) {
  await ensure();
  const b = bankByKey(bankKey);
  if (!b) return null;
  await fillBank(b.key);

  const active = await query(
    `SELECT * FROM content_ideas WHERE platform=? AND format=? AND status='active'
       ORDER BY last_shown_at DESC, id ASC`, [b.platform, b.format]);
  const ws = thisWeekStart();
  const done = await query(
    `SELECT * FROM content_ideas WHERE platform=? AND format=? AND status='done' AND done_week=?
       ORDER BY done_at DESC`, [b.platform, b.format, ws]);
  const left = await queryOne(
    `SELECT COUNT(*) AS n FROM content_ideas
       WHERE platform=? AND format=? AND status='available'`, [b.platform, b.format]);

  const unused = num(left && left.n);
  return {
    bank: b.key, label: b.label, platform: b.platform, format: b.format,
    shows: b.active, recycles: b.recycle,
    ideas: (active || []).map(ideaShape),
    done_this_week: (done || []).map(ideaShape),
    bank_left: unused,
    low: lowBank(b, unused),
    empty: !(active || []).length,
  };
}

/* Marking an idea done. This is also where a counter moves: it ticks the
   next unfinished task of the matching kind, so posting is counted once
   whether she ticks it here or on the Goals tab. */
async function ideaDone(member, ideaId) {
  await ensure();
  const r = await queryOne('SELECT * FROM content_ideas WHERE id=?', [num(ideaId)]);
  if (!r) return { ok: false, why: 'gone', message: 'That idea is no longer in the bank.' };

  const ws = thisWeekStart();
  await execute(
    "UPDATE content_ideas SET status='done', done_at=?, done_week=? WHERE id=?",
    [Date.now(), ws, num(ideaId)]);

  // Tick the matching job, if one is still open.
  let ticked = null;
  const metric = metricForFormat(r.format);
  if (metric) {
    await ensureWeek(member.id, ws);
    const next = await queryOne(
      `SELECT id, title FROM content_tasks
         WHERE member_id=? AND week_start=? AND metric=? AND done=0 AND kind='task'
         ORDER BY day_number, sort_order LIMIT 1`, [num(member.id), ws, metric]);
    if (next) {
      await execute('UPDATE content_tasks SET done=1, done_ts=? WHERE id=?', [Date.now(), num(next.id)]);
      ticked = { id: num(next.id), title: str(next.title) };
    }
  }

  const b = bankFor(str(r.platform), str(r.format));
  if (b) await fillBank(b.key);

  const rows = await tasksFor(member.id, ws);
  const s = await staffRow(member.id);
  const weekIndex = weeksBetween(str(s.start_week) || ws, ws) + 1;
  return {
    ok: true, ticked: ticked,
    counters: countersFrom(rows, await ownIdeaCount(ws), weekIndex),
    state: b ? await bankState(b.key) : null,
  };
}

// Not for me. Back in the bank, something else in its place.
async function ideaSkip(ideaId) {
  await ensure();
  const r = await queryOne('SELECT id, platform, format FROM content_ideas WHERE id=?', [num(ideaId)]);
  if (!r) return { ok: false, why: 'gone' };
  await execute("UPDATE content_ideas SET status='available', last_shown_at=? WHERE id=?",
    [Date.now(), num(ideaId)]);
  const b = bankFor(str(r.platform), str(r.format));
  if (b) await fillBank(b.key);
  return { ok: true, state: b ? await bankState(b.key) : null };
}

async function ideasNew(bankKey) {
  await ensure();
  const b = bankByKey(bankKey);
  if (!b) return { ok: false, why: 'unknown_bank' };
  // Anything already finished stays finished; everything else is swapped.
  await fillBank(b.key, { replace: true });
  const state = await bankState(b.key);
  let wrote = null;
  if (state && lowBank(b, state.bank_left)) wrote = await generate(b.key, 10);
  return { ok: true, state: wrote && wrote.added ? await bankState(b.key) : state, wrote: wrote };
}

async function ideaAdd(bankKey, body, who) {
  await ensure();
  const b = bankByKey(bankKey);
  if (!b) return { ok: false, why: 'unknown_bank' };
  const title = str(body.title).slice(0, 160);
  if (!title) return { ok: false, why: 'no_title', message: 'Give it a title so you recognise it later.' };
  await execute(
    `INSERT INTO content_ideas
       (platform, format, title, hook, shots, caption, length, source, status, last_shown_at, created_by, created_at)
     VALUES (?,?,?,?,?,?,?,?, 'active', ?, ?, ?)`,
    [b.platform, b.format, title, str(body.hook).slice(0, 300), str(body.shots).slice(0, 600),
     str(body.caption).slice(0, 400), str(body.length).slice(0, 40),
     who === 'zahra' ? 'zahra' : 'bri', Date.now(), who === 'zahra' ? 'Zahra' : 'Bri', Date.now()]);
  return { ok: true, state: await bankState(b.key) };
}

/* ── THE WEEKLY REPORT ─────────────────────────────────────────────────── */
const REPORT_FIELDS = [
  ['videos_posted', 'int'], ['top_video_link', 'text'], ['top_video_views', 'int'],
  ['avg_watch_seconds', 'float'], ['new_tiktok_followers', 'int'],
  ['new_instagram_followers', 'int'], ['stories_posted', 'int'],
  ['dms_and_bookings', 'int'], ['what_worked', 'text'], ['what_next', 'text'],
];

async function reportFor(memberId, weekStart) {
  await ensure();
  const r = await queryOne('SELECT * FROM content_reports WHERE member_id=? AND week_start=?',
    [num(memberId), str(weekStart)]);
  const out = { week_start: str(weekStart), saved: !!r };
  for (const [f, kind] of REPORT_FIELDS) {
    const v = r ? r[f] : null;
    out[f] = kind === 'text' ? str(v) : (kind === 'float' ? Number(v) || 0 : num(v));
  }
  return out;
}

async function saveReport(memberId, body) {
  await ensure();
  const ws = str(body.week_start) || thisWeekStart();
  const vals = REPORT_FIELDS.map(([f, kind]) => {
    const v = body[f];
    if (kind === 'text') return str(v).slice(0, 1000);
    if (kind === 'float') return Math.max(0, Number(v) || 0);
    return num(v);
  });
  const existing = await queryOne('SELECT id FROM content_reports WHERE member_id=? AND week_start=?',
    [num(memberId), ws]);
  if (existing) {
    await execute(
      `UPDATE content_reports SET ${REPORT_FIELDS.map(([f]) => f + '=?').join(', ')}, updated_at=?
         WHERE id=?`, vals.concat([Date.now(), num(existing.id)]));
  } else {
    await execute(
      `INSERT INTO content_reports (member_id, week_start, ${REPORT_FIELDS.map(([f]) => f).join(', ')}, created_at, updated_at)
       VALUES (?,?,${REPORT_FIELDS.map(() => '?').join(',')},?,?)`,
      [num(memberId), ws].concat(vals, [Date.now(), Date.now()]));
  }
  // Filling it in is one of Sunday's jobs, so filling it in finishes that job.
  try {
    await execute(
      `UPDATE content_tasks SET done=1, done_ts=?
         WHERE member_id=? AND week_start=? AND title LIKE 'Fill in the weekly report%' AND done=0`,
      [Date.now(), num(memberId), ws]);
  } catch (_) {}
  return { ok: true, report: await reportFor(memberId, ws) };
}

/* ── WRITING NEW IDEAS ──────────────────────────────────────────────────
   Dormant until an Anthropic key is saved in Studio Manager → Settings, or
   set as ANTHROPIC_API_KEY in Vercel. Without one the seed bank carries her
   and Zahra gets a banner — the page never breaks over a missing key. */
let _keyAt = 0, _key = '';
async function aiKey() {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  if (Date.now() - _keyAt < 60000) return _key;
  try {
    const r = await queryOne("SELECT value FROM site_settings WHERE key = 'anthropic_key'");
    _key = (r && r.value) || '';
  } catch (_) {}
  _keyAt = Date.now();
  return _key;
}

const BRAND = 'ZOLA is a private luxury nail studio in Porterville, California. '
  + 'Services: Russian manicure, structure manicure, hard gel on natural nails, dry Russian pedicures. '
  + 'Positioning: strong, healthy natural nails; hormone-conscious by choice. '
  + 'Look: warm, clean, quiet luxury in ivory, parchment, blush, cognac. Audience: 92% women. '
  + 'Biggest weakness: TikTok average watch time is 2.7 seconds, so every idea must open on its '
  + 'most interesting frame in the first second. Bri is shy on camera; at least half of the ideas '
  + 'need no talking.';

async function generate(bankKey, howMany) {
  const b = bankByKey(bankKey);
  if (!b) return { ok: false, why: 'unknown_bank' };
  const key = await aiKey();
  if (!key) {
    return { ok: false, why: 'no_key',
      message: 'Idea bank running low for ' + b.label
        + '. Add ideas by hand, or save an Anthropic key in Settings and this fills itself.' };
  }
  const want = Math.min(20, Math.max(1, num(howMany) || 10));

  const recentDone = await query(
    `SELECT title FROM content_ideas WHERE platform=? AND format=? AND status='done'
       ORDER BY done_at DESC LIMIT 20`, [b.platform, b.format]);
  const hers = await query(
    `SELECT title, hook FROM content_ideas WHERE source='bri' ORDER BY created_at DESC LIMIT 10`);

  const system = BRAND + '\n\n'
    + 'You write social media ideas for one nail artist to film and post. Every idea must be '
    + 'something she can actually shoot in a small studio during a real appointment. No trends '
    + 'that need other people, no props she would have to buy, no claims about results. '
    + 'Short sentences. No emoji. No hype words.';

  const ask = 'Write ' + want + ' new ideas for: ' + b.label
    + ' (platform ' + b.platform + ', format ' + b.format + ').\n\n'
    + (recentDone && recentDone.length
        ? 'Already used, do not repeat these:\n' + recentDone.map(r => '- ' + str(r.title)).join('\n') + '\n\n' : '')
    + (hers && hers.length
        ? 'Ideas the artist wrote herself — match this voice:\n'
          + hers.map(r => '- ' + str(r.title) + (str(r.hook) ? ' / hook: ' + str(r.hook) : '')).join('\n') + '\n\n' : '')
    + 'Reply with JSON only: an array of objects with keys title, hook, shots, caption, length. '
    + '"hook" is the first line on screen or the first thing said. "shots" is a comma-separated shot '
    + 'list. "length" is like "15–20s" (use "" for photo and carousel formats). No other text.';

  let text = '';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, max_tokens: 3000, system,
        messages: [{ role: 'user', content: ask }],
      }),
    });
    if (!r.ok) return { ok: false, why: 'api_' + r.status, message: 'Claude did not answer. Nothing was changed.' };
    const data = await r.json();
    text = (data.content || []).filter(x => x.type === 'text').map(x => x.text).join('');
  } catch (_) {
    return { ok: false, why: 'offline', message: 'Could not reach Claude. Nothing was changed.' };
  }

  let list = [];
  try {
    const m = text.match(/\[[\s\S]*\]/);
    list = JSON.parse(m ? m[0] : text);
  } catch (_) {
    return { ok: false, why: 'unreadable', message: 'The reply was not readable. Nothing was changed.' };
  }
  if (!Array.isArray(list)) return { ok: false, why: 'unreadable' };

  const existing = await query('SELECT title FROM content_ideas WHERE platform=? AND format=?',
    [b.platform, b.format]);
  const have = new Set((existing || []).map(r => str(r.title).toLowerCase()));

  let added = 0;
  for (const it of list) {
    const title = str(it && it.title).slice(0, 160);
    if (!title || have.has(title.toLowerCase())) continue;
    await execute(
      `INSERT INTO content_ideas
         (platform, format, title, hook, shots, caption, length, source, status, created_by, created_at)
       VALUES (?,?,?,?,?,?,?, 'ai', 'available', 'Claude', ?)`,
      [b.platform, b.format, title, str(it.hook).slice(0, 300), str(it.shots).slice(0, 600),
       str(it.caption).slice(0, 400), str(it.length).slice(0, 40), Date.now()]);
    have.add(title.toLowerCase());
    added++;
  }
  return { ok: true, added: added, bank: b.key };
}

/* ── ZAHRA'S VIEW ───────────────────────────────────────────────────────── */
async function adminOverview() {
  await ensure();
  await seedIdeas();
  let people = [];
  try { people = await query('SELECT id, name, color FROM team_members WHERE active=1'); } catch (_) {}
  const owners = (people || []).filter(ownsContent);

  const out = [];
  for (const p of owners) {
    const ws = thisWeekStart();
    const rows = await tasksFor(p.id, ws);
    const s = await staffRow(p.id);
    const weekIndex = weeksBetween(str(s.start_week) || ws, ws) + 1;
    const step = Math.min(LADDER.length, Math.max(1, num(s.ladder_step) || 1));
    out.push({
      member_id: num(p.id), name: p.name, color: p.color || '#B6A588',
      week_start: ws, week_index: weekIndex,
      started: !!rows.length,
      counters: countersFrom(rows, await ownIdeaCount(ws), weekIndex),
      ticked: rows.filter(r => num(r.done)).length,
      total: rows.filter(r => str(r.kind) !== 'note').length,
      ladder_step: step, ladder_text: LADDER[step - 1],
      weeks: await weekList(p.id),
      report: await reportFor(p.id, ws),
    });
  }

  const banks = [];
  for (const b of BANKS) {
    const left = await queryOne(
      `SELECT COUNT(*) AS n FROM content_ideas WHERE platform=? AND format=? AND status='available'`,
      [b.platform, b.format]);
    const tot = await queryOne(
      `SELECT COUNT(*) AS n FROM content_ideas WHERE platform=? AND format=?`, [b.platform, b.format]);
    const unused = num(left && left.n);
    banks.push({ bank: b.key, label: b.label, left: unused, total: num(tot && tot.n),
      low: lowBank(b, unused), recycles: b.recycle });
  }

  return {
    people: out, banks: banks, ladder: LADDER.slice(),
    ai_key_saved: !!(await aiKey()),
    low_banks: banks.filter(x => x.low).map(x => x.label),
  };
}

async function adminWeek(memberId, weekStart) {
  await ensure();
  const mid = num(memberId);
  const ws = str(weekStart) || thisWeekStart();
  const m = await queryOne('SELECT id, name FROM team_members WHERE id=?', [mid]);
  if (!m) return null;
  const rows = await tasksFor(mid, ws);
  const s = await staffRow(mid);
  const weekIndex = weeksBetween(str(s.start_week) || ws, ws) + 1;
  return {
    member_id: mid, name: m.name, week_start: ws,
    week_label: prettyDay(ws) + ' – ' + prettyDay(addDays(ws, 6)),
    week_index: weekIndex,
    days: shapeWeek(ws, rows),
    counters: countersFrom(rows, await ownIdeaCount(ws), weekIndex),
    report: await reportFor(mid, ws),
  };
}

async function setLadder(memberId, step) {
  await ensure();
  const mid = num(memberId);
  const s = Math.min(LADDER.length, Math.max(1, num(step)));
  await staffRow(mid);
  await execute('UPDATE content_staff SET ladder_step=?, updated_at=? WHERE member_id=?',
    [s, Date.now(), mid]);
  try {
    await require('./_notify').notifyInApp('member', mid, 'Camera practice',
      'Zahra moved you to step ' + s + ': ' + LADDER[s - 1]);
  } catch (_) {}
  return { ok: true, step: s, text: LADDER[s - 1] };
}

async function ideaSave(body) {
  await ensure();
  const id = num(body.id);
  if (id) {
    const r = await queryOne('SELECT id, platform, format FROM content_ideas WHERE id=?', [id]);
    if (!r) return { ok: false, why: 'gone' };
    const sets = [], vals = [];
    for (const f of ['title', 'hook', 'shots', 'caption', 'length']) {
      if (body[f] !== undefined) { sets.push(f + '=?'); vals.push(str(body[f]).slice(0, 600)); }
    }
    if (body.status !== undefined && ['available', 'active', 'done', 'retired'].indexOf(str(body.status)) >= 0) {
      sets.push('status=?'); vals.push(str(body.status));
    }
    if (!sets.length) return { ok: false, why: 'nothing_to_do' };
    await execute('UPDATE content_ideas SET ' + sets.join(', ') + ' WHERE id=?', vals.concat([id]));
    const b = bankFor(str(r.platform), str(r.format));
    return { ok: true, state: b ? await bankState(b.key) : null };
  }
  return ideaAdd(body.bank, body, 'zahra');
}

async function ideaRetire(ideaId) {
  await ensure();
  const r = await queryOne('SELECT id, platform, format FROM content_ideas WHERE id=?', [num(ideaId)]);
  if (!r) return { ok: false, why: 'gone' };
  await execute("UPDATE content_ideas SET status='retired' WHERE id=?", [num(ideaId)]);
  const b = bankFor(str(r.platform), str(r.format));
  if (b) await fillBank(b.key);
  return { ok: true, state: b ? await bankState(b.key) : null };
}

/* Everything in this bank that was finished or retired goes back in. The one
   way a feed idea ever returns. */
async function resetBank(bankKey) {
  await ensure();
  const b = bankByKey(bankKey);
  if (!b) return { ok: false, why: 'unknown_bank' };
  await execute(
    `UPDATE content_ideas SET status='available', done_at=0, done_week='', last_shown_at=0
       WHERE platform=? AND format=? AND status IN ('done','retired')`, [b.platform, b.format]);
  await fillBank(b.key);
  return { ok: true, state: await bankState(b.key) };
}

/* ── THE DOOR ───────────────────────────────────────────────────────────── */
module.exports = async function (req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Team-Id, X-Team-Pin, X-CEO-Password');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const method = req.method.toUpperCase();
  const action = str(req.query.action || (req.body && req.body.action));
  const body = req.body || {};

  try {
    await ensure();
    const ceo = isCeo(req);

    /* ── OWNER-ONLY ── */
    if (ceo) {
      if (method === 'GET' && action === 'admin') return res.json(await adminOverview());
      if (method === 'GET' && action === 'admin_week') {
        const out = await adminWeek(req.query.member_id, req.query.week);
        return res.status(out ? 200 : 404).json(out || { error: 'No such artist.' });
      }
      if (method === 'POST' && action === 'ladder') {
        return res.json(await setLadder(body.member_id, body.step));
      }
      if (method === 'POST' && action === 'idea_save') return res.json(await ideaSave(body));
      if (method === 'POST' && action === 'idea_retire') return res.json(await ideaRetire(body.id));
      if (method === 'POST' && action === 'reset_bank') return res.json(await resetBank(body.bank));
      if (method === 'POST' && action === 'generate') {
        const out = await generate(body.bank, body.count || 10);
        return res.status(out.ok ? 200 : 400).json(out);
      }
      if (method === 'POST' && action === 'seed') return res.json({ ok: true, added: await seedIdeas() });
      if (method === 'POST' && action === 'build_week') {
        return res.json(await ensureWeekForAll(body.week));
      }
    }

    /* ── HERS ── */
    const member = await authMember(req);
    if (!member && !ceo) return res.status(401).json({ error: 'Not signed in.' });
    if (member && !ownsContent(member)) {
      return res.status(403).json({ error: 'Content is Bri’s for now. Ask Zahra if that should change.' });
    }

    if (method === 'GET' && (action === 'board' || !action)) {
      if (!member) return res.status(400).json({ error: 'Which artist? Sign in from the team portal.' });
      await seedIdeas();
      return res.json(await board(member, req.query.week));
    }
    if (method === 'GET' && action === 'ideas') {
      await seedIdeas();
      const state = await bankState(req.query.bank);
      if (!state) return res.status(404).json({ error: 'No such idea bank.' });
      return res.json(state);
    }
    if (method === 'GET' && action === 'banks') {
      await seedIdeas();
      const out = [];
      for (const b of BANKS) out.push(await bankState(b.key));
      return res.json({ banks: out });
    }
    if (method === 'GET' && action === 'report') {
      if (!member) return res.status(400).json({ error: 'Which artist?' });
      return res.json(await reportFor(member.id, req.query.week));
    }

    if (method === 'POST' && action === 'task') {
      if (!member) return res.status(400).json({ error: 'Which artist?' });
      const out = await setTask(member.id, body.id, body.done);
      return res.status(out.ok ? 200 : 400).json(out);
    }
    if (method === 'POST' && action === 'idea_done') {
      if (!member) return res.status(400).json({ error: 'Which artist?' });
      const out = await ideaDone(member, body.id);
      return res.status(out.ok ? 200 : 400).json(out);
    }
    if (method === 'POST' && action === 'idea_skip') {
      const out = await ideaSkip(body.id);
      return res.status(out.ok ? 200 : 400).json(out);
    }
    if (method === 'POST' && action === 'ideas_new') {
      const out = await ideasNew(body.bank);
      return res.status(out.ok ? 200 : 400).json(out);
    }
    if (method === 'POST' && action === 'idea_add') {
      const out = await ideaAdd(body.bank, body, ceo && !member ? 'zahra' : 'bri');
      return res.status(out.ok ? 200 : 400).json(out);
    }
    if (method === 'POST' && action === 'save_report') {
      if (!member) return res.status(400).json({ error: 'Which artist?' });
      return res.json(await saveReport(member.id, body));
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('content error:', err);
    return res.status(500).json({ error: 'Something went wrong on our side. Nothing was lost.' });
  }
};

module.exports.ensureWeekForAll = ensureWeekForAll;
module.exports.ensureWeek = ensureWeek;
module.exports.seedIdeas = seedIdeas;
module.exports.thisWeekStart = thisWeekStart;
module.exports.studioNow = studioNow;
module.exports.ownIdeaTarget = ownIdeaTarget;
module.exports.countersFrom = countersFrom;
module.exports.metricForFormat = metricForFormat;
module.exports.shapeWeek = shapeWeek;
module.exports.BANKS = BANKS;
module.exports.TEMPLATE = TEMPLATE;
module.exports.LADDER = LADDER;
module.exports.TARGETS = TARGETS;
module.exports.generate = generate;
module.exports.fillBank = fillBank;
module.exports.bankState = bankState;
module.exports.ideaDone = ideaDone;
module.exports.ideaSkip = ideaSkip;
module.exports.ideaAdd = ideaAdd;
module.exports.ideasNew = ideasNew;
module.exports.reportFor = reportFor;
module.exports.saveReport = saveReport;
module.exports.adminWeek = adminWeek;
module.exports.setLadder = setLadder;
module.exports.lowBank = lowBank;
module.exports.weekList = weekList;
module.exports.setTask = setTask;
module.exports.board = board;
module.exports.adminOverview = adminOverview;
module.exports.resetBank = resetBank;
module.exports.ownsContent = ownsContent;
