const express = require('express');
const app = express();

// Stripe webhook needs raw body BEFORE global JSON parsing
app.post('/api/stripe-webhook', express.raw({ type: 'application/json' }), require('./_stripe-webhook'));

// JSON body parsing for all other routes
// Photos travel as data-URLs in the JSON body. express.json() defaults to a
// 100KB limit, which silently 413d every real phone photo while tiny test
// images sailed through — the handlers already cap uploads at ~900KB, so the
// parser has to allow at least that much to reach them.
app.use(express.json({ limit: '6mb' }));

/* Apple Pay checks for this file on the domain before it will show a wallet
   button anywhere on the site. Read from data/ rather than served as a
   static file: it has no extension and lives in a dot-directory, which is
   the sort of thing a build drops without saying so. */
app.get('/.well-known/apple-developer-merchantid-domain-association', (req, res) => {
  try {
    const path = require('path');
    const body = require('fs').readFileSync(
      path.join(__dirname, '..', 'data', 'apple-pay-domain-association.txt'), 'utf8');
    res.setHeader('Content-Type', 'text/plain');
    return res.status(200).send(body.trim());
  } catch (err) {
    return res.status(500).send('');
  }
});

// Original site API routes
app.all('/api/services',         require('./_services'));
app.all('/api/deals',            require('./_deals-api'));
app.all('/api/admin-search',     require('./_admin-search'));
app.all('/api/availability',     require('./_availability'));
app.all('/api/bookings',         require('./_bookings'));
app.all('/api/addons',           require('./_addons'));

// Member routes
app.all('/api/member-signup',    require('./_member-signup'));
app.all('/api/member-login',     require('./_member-login'));
app.all('/api/member-profile',   require('./_member-profile'));
app.all('/api/member-passkey',   require('./_member-passkey'));
app.all('/api/booking-windows',  require('./_booking-windows'));
app.all('/api/qr-generate',      require('./_qr-generate'));
app.all('/api/qr-verify',        require('./_qr-verify'));
app.all('/api/referral',         require('./_referral'));

// Staff routes
app.all('/api/staff-auth',       require('./_staff-auth'));
app.all('/api/staff-data',       require('./_staff-data'));

// Admin routes
app.all('/api/admin-auth',       require('./_admin-auth'));
app.all('/api/admin-members',    require('./_admin-members'));
app.all('/api/admin-revenue',    require('./_admin-revenue'));
app.all('/api/admin-messaging',  require('./_admin-messaging'));
app.all('/api/admin-inventory',  require('./_admin-inventory'));
app.all('/api/admin-schedule',   require('./_admin-schedule'));
app.all('/api/waitlist',         require('./_waitlist'));
app.all('/api/no-show',          require('./_no-show'));

// CEO dashboard routes
app.all('/api/ceo-data',         require('./_ceo-data'));
app.all('/api/calendar-blocks',  require('./_calendar-blocks'));

// Worker portal routes (legacy — kept for backwards compatibility)
app.all('/api/worker',           require('./_worker'));

// Team Member system (owner manager + team portal + client chat) — Turso-backed
app.all('/api/manager',          require('./_manager'));
app.all('/api/team',             require('./_team'));

// AI (Ask Zola chat + owner reply drafts), inquiries inbox, editable site settings
app.all('/api/chat',             require('./_ai'));
app.all('/api/ai',               require('./_ai'));
app.all('/api/inquiries',        require('./_inquiries'));
app.all('/api/site-settings',    require('./_site-settings'));
app.all('/api/clients',          require('./_clients'));
app.all('/api/notifications',    require('./_notifications'));
app.all('/api/pay',              require('./_pay'));
app.all('/api/account',          require('./_account'));
app.all('/api/photos',           require('./_photos'));
app.all('/api/coverage',         require('./_coverage'));
app.all('/api/roster',           require('./_roster'));
app.all('/api/proof',            require('./_proof'));
app.all('/api/nail-health',      require('./_nail-health'));
app.all('/api/inventory',        require('./_inventory'));
app.all('/api/kiosk',            require('./_kiosk'));
app.all('/api/pressons',         require('./_pressons'));
app.all('/api/shopig',           require('./_shopig'));
app.all('/api/promo',            require('./_promo').handler);
app.all('/api/push',             require('./_push').handler);
app.all('/api/goals',            require('./_goals'));
app.all('/api/perks',            require('./_perks'));
app.all('/api/client-link',      require('./_client-link-api'));
app.all('/api/insights',         require('./_insights'));
app.all('/api/people',           require('./_roster-people'));
app.all('/api/money',            require('./_money'));
app.all('/api/pay-handles',      require('./_pay-handles'));
app.all('/api/save-card',        require('./_save-card'));
app.all('/api/cards',            require('./_cards'));
app.all('/api/charge',           require('./_charge'));
app.all('/api/settle',           require('./_settle'));
app.all('/api/recap',            require('./_recap'));
app.all('/api/social',           require('./_social'));
app.all('/api/content',          require('./_content'));
app.all('/api/bf',               require('./_bf'));
app.all('/api/giftcards',        require('./_giftcards'));
app.all('/api/social-connect',   require('./_social-connect'));
app.all('/api/reconcile',        require('./_reconcile'));

/* Anything her rules have queued and is now due. Runs at most once a
   minute and never blocks the request it rode in on — a delayed email
   should not wait for a quiet afternoon or for the daily cron. */
app.use(function (req, res, next) {
  try { require('./_email-rules').flush().catch(function () {}); } catch (_) {}
  next();
});
app.all('/api/team-math',        require('./_team-math'));
app.all('/api/reports',          require('./_reports'));
app.all('/api/journeys',         require('./_journeys'));
app.all('/api/contacts',         require('./_contacts'));
app.all('/api/photo',            require('./_photo'));
app.all('/api/earlybird',        require('./_earlybird'));
app.all('/api/upgrade',          require('./_upgrade'));
app.all('/api/cancel-membership', require('./_cancel-membership'));
app.all('/api/attention',        require('./_attention'));
app.all('/api/plans',            require('./_plans'));
app.all('/api/visit',            require('./_visit'));
app.all('/api/careers',          require('./_careers'));
app.all('/api/marketing',        require('./_marketing'));
app.all('/api/classes',          require('./_classes'));
app.all('/api/analytics',        require('./_analytics'));
app.all('/api/dashboard',        require('./_dashboard'));
app.all('/api/passkey',          require('./_passkey'));
app.all('/api/ai-visibility',    require('./_ai-visibility'));
app.all('/api/growth',           require('./_growth'));

// A plain-text summary of the studio for AI assistants, built from the live
// menu on every request so it never quotes an old price.
app.get('/llms.txt', (req, res) => require('./_ai-visibility').llmsTxt(req, res));

// Reminders (24h + 2h before appointment — call daily via cron)
app.all('/api/reminders',        require('./_reminders'));

module.exports = app;
