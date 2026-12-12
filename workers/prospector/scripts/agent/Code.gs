/**
 * Mobius outbox agent.
 *
 * Runs inside the founder's own Google Workspace mailbox (mario@mobiusintegration.com) as a web app
 * that executes as him. The prospector Worker (workers/prospector/src/outbox.js) calls it to:
 *   send   one email (a first email, or a follow-up: a reply in the first email's thread when the Gmail
 *          advanced service is on, else its own "Following up:" email)
 *   poll   report new replies and bounces
 *   draft  leave a reply DRAFT (never sent) in the thread where a prospect wrote back, optionally with
 *          a PDF attached (since 2026-11-24, src/replykit.js); the founder reads it and sends it himself
 *   ping   say who it runs as and how many it has sent today
 *   trash_bounces  move bounce notices the Worker has already logged to Trash (since 2026-12-12): only
 *          the listed messages, each re-checked here as a real bounce for the address the Worker named,
 *          never the thread (it holds the founder's sent email) and never a permanent delete (Trash
 *          keeps them 30 days). Earlier "will retry" notices for the same address in that thread go too.
 *   list_bounces   READ: bounce notices still in the inbox, so the Worker can match them to its log
 *   recent READ-ONLY: recent threads with their messages' plain-text bodies, so Claude can read the
 *          mailbox (since 2026-12-10, scripts/inbox-read.mjs). Its own secret, separate from the send
 *          token: the SHA-256 of that secret goes in Script Properties as READ_TOKEN_SHA256 (Project
 *          Settings > Script Properties), never in this file. It only searches and reads: it never
 *          sends, drafts, labels, archives, marks read or deletes anything.
 *
 * The same file runs in every Mobius mailbox. In a mailbox that should only be readable, leave
 * __TOKEN_SHA256__ below as it is: no token matches it, so send, poll and draft are refused there.
 *
 * Why a script in the mailbox, not an email service: Cloudflare's email service is transactional-only,
 * and sending from the real mailbox keeps every email in his Sent folder and every reply in his inbox.
 *
 * Safety, enforced here whatever the caller asks:
 *   - Every request must carry a token whose SHA-256 matches TOKEN_SHA256 (the token itself isn't here).
 *   - At most DAILY_MAX emails a day, one recipient each, never to the mailbox's own domain.
 *   - Every body must contain the marketing-email notice (CAN-SPAM), so the script can't be used to send
 *     arbitrary mail.
 *   - A follow-up is refused if anyone but the founder has written in that thread.
 *   - A draft is only ever a reply to a message that person sent us, it is never sent, and a thread that
 *     already has a draft waiting gets no second one.
 * To stop everything: Deploy > Manage deployments > Archive, or delete this project.
 */

var TOKEN_SHA256 = '__TOKEN_SHA256__';
var DAILY_MAX = 30;
var LABEL = 'Mobius outreach';
var NOTICE = 'This is a marketing email from Mobius Integration';
var TZ = 'America/New_York';
var SENDER_NAME = 'Mario Barillas';
var READ_MAX_THREADS = 100;   // `recent`: most threads per call
var READ_MAX_MESSAGES = 300;  // `recent`: most messages per call, across all threads
var READ_BODY_CHARS = 5000;   // `recent`: each message's body is cut to this many characters

// Run this once from the editor (Run > authorize) to approve the permissions.
function authorize() {
  GmailApp.getInboxUnreadCount();
  return me_();
}

function doGet() {
  return json_({ ok: true, service: 'mobius-outbox' });
}

function doPost(e) {
  var req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad request' }); }
  if (!req || typeof req !== 'object') return json_({ ok: false, error: 'bad request' });
  // Reading has its own secret and needs no lock (it changes nothing).
  if (req.action === 'recent') {
    if (!readAuthorized_(req.token)) return json_({ ok: false, error: 'unauthorized' });
    try { return json_(recent_(req)); } catch (err) { return json_({ ok: false, error: String((err && err.message) || err) }); }
  }
  if (!authorized_(req.token)) return json_({ ok: false, error: 'unauthorized' });
  var lock = LockService.getScriptLock();
  try { lock.waitLock(25000); } catch (err) { return json_({ ok: false, error: 'busy' }); }
  try {
    if (req.action === 'ping') return json_({ ok: true, me: me_(), sentToday: counter_().n, dailyMax: DAILY_MAX });
    if (req.action === 'send') return json_(send_(req));
    if (req.action === 'poll') return json_(poll_(req));
    if (req.action === 'draft') return json_(draft_(req));
    if (req.action === 'trash_bounces') return json_(trashBounces_(req));
    if (req.action === 'list_bounces') return json_(listBounces_(req));
    return json_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function sha256Hex_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function authorized_(token) {
  return typeof token === 'string' && token.length >= 32 && sha256Hex_(token) === TOKEN_SHA256;
}

function me_() {
  return Session.getEffectiveUser().getEmail().toLowerCase();
}

function addr_(s) {
  var m = /<([^>]+)>/.exec(String(s || ''));
  return (m ? m[1] : String(s || '')).trim().toLowerCase();
}

// The display name in a From header ('"Jennifer Garner" <jen@example.com>' -> 'Jennifer Garner'), or ''.
function name_(s) {
  var m = /^\s*"?([^"<]*?)"?\s*</.exec(String(s || ''));
  return m ? m[1].trim().slice(0, 80) : '';
}

function isBounceSender_(a) {
  return /^(mailer-daemon|postmaster)@/.test(a);
}

function today_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function counter_() {
  var p = PropertiesService.getScriptProperties();
  var day = today_();
  return { day: day, n: p.getProperty('day') === day ? Number(p.getProperty('count') || 0) : 0 };
}

function bump_() {
  var c = counter_();
  var p = PropertiesService.getScriptProperties();
  p.setProperty('day', c.day);
  p.setProperty('count', String(c.n + 1));
  return c.n + 1;
}

function label_(thread) {
  var l = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  l.addToThread(thread);
}

// ---------------------------------------------------------------------------
// send

function findThread_(to, subject, threadId) {
  if (threadId) {
    try { var t = GmailApp.getThreadById(threadId); if (t) return t; } catch (err) { /* fall through to the search */ }
  }
  var words = subject.replace(/^(re:\s*)+/i, '').replace(/["()]/g, ' ');
  var found = GmailApp.search('in:sent to:' + to + ' subject:(' + words + ') newer_than:60d', 0, 1);
  return found.length ? found[0] : null;
}

// True when anyone but us (bounce notices and out-of-office replies don't count) wrote in the thread.
function hasOtherSender_(thread, me) {
  var msgs = thread.getMessages();
  for (var i = 0; i < msgs.length; i++) {
    var from = addr_(msgs[i].getFrom());
    if (from !== me && !isBounceSender_(from) && !isAuto_(msgs[i])) return true;
  }
  return false;
}

// Has this person written to us at all lately (in any thread, not counting automatic replies)?
function hasReplied_(to) {
  var threads = GmailApp.search('from:' + to + ' newer_than:60d', 0, 10);
  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      if (addr_(msgs[j].getFrom()) === to && !isAuto_(msgs[j])) return true;
    }
  }
  return false;
}

function send_(req) {
  var to = String(req.to || '').trim().toLowerCase();
  if (!/^[^\s@<>",;:()]+@[^\s@<>",;:()]+\.[a-z]{2,}$/.test(to)) return { ok: false, error: 'bad address' };
  var me = me_();
  if (to === me || to.split('@')[1] === me.split('@')[1]) return { ok: false, error: 'refusing to email the own domain' };
  var subject = String(req.subject || '').replace(/[\r\n]+/g, ' ').trim();
  var body = String(req.body || '');
  if (!subject || subject.length > 200) return { ok: false, error: 'bad subject' };
  if (body.length < 40 || body.length > 6000) return { ok: false, error: 'bad body length' };
  if (body.indexOf(NOTICE) < 0) return { ok: false, error: 'the marketing notice is missing' };
  if (counter_().n >= DAILY_MAX) return { ok: false, error: 'daily limit reached' };

  // A follow-up never goes to someone who has already written back, in this thread or any other.
  if (req.followUp) {
    var earlier = findThread_(to, subject, req.threadId);
    if ((earlier && hasOtherSender_(earlier, me)) || hasReplied_(to)) return { ok: false, replied: true };
    // In the same thread when possible: a real reply to our first email (see threadedSend_).
    var original = earlier ? ourFirstTo_(earlier, me, to) : null;
    var sent = null;
    if (original && typeof Gmail !== 'undefined') {
      try { sent = threadedSend_(original, to, subject, body); } catch (err) { sent = null; }
    }
    if (sent) {
      // It went out: count it and report where it went, whatever happens next (never send it twice).
      var count = bump_();
      var out = { ok: true, threaded: true, message_id: sent.id, thread_id: sent.threadId || earlier.getId(), sent_today: count, to: to };
      try {
        var m = GmailApp.getMessageById(sent.id);
        out.to = m.getTo();
        out.thread_id = m.getThread().getId();
        label_(m.getThread());
      } catch (err) { /* the send already happened; the Worker checks `to` */ }
      return out;
    }
  }
  // Otherwise every email is a new message with its own subject. (GmailApp's reply functions answer the
  // sender of the last message, which for a follow-up is the founder himself: tested 2026-11-23, they
  // landed in his own inbox.) A follow-up sent this way gets an honest "Following up:" subject.
  var subj = req.followUp ? 'Following up: ' + subject.replace(/^((re|following up):\s*)+/i, '') : subject;
  var message = GmailApp.createDraft(to, subj, body, { name: SENDER_NAME }).send();
  var thread = message.getThread();
  label_(thread);
  return { ok: true, thread_id: thread.getId(), message_id: message.getId(), sent_today: bump_(), to: message.getTo() };
}

// ---------------------------------------------------------------------------
// Threaded follow-ups (2026-11-24)
//
// A follow-up reads best as a reply in the thread of our first email ("Re: <subject>", addressed to
// them). GmailApp can't send that: its reply functions answer the sender of the last message (us). So
// the reply is written by hand, with In-Reply-To and References pointing at our first email's
// Message-ID, and sent with the Gmail API (the Gmail advanced service, Services > Gmail API). Without
// that service (`Gmail` undefined), or if building the reply fails, send_ falls back to its own
// "Following up:" email.

// Our first message to `to` in this thread, or null.
function ourFirstTo_(thread, me, to) {
  var msgs = thread.getMessages();
  for (var i = 0; i < msgs.length; i++) {
    if (addr_(msgs[i].getFrom()) === me && String(msgs[i].getTo() || '').toLowerCase().indexOf(to) >= 0) return msgs[i];
  }
  return null;
}

// A header value, RFC 2047-encoded when it isn't plain ASCII.
function mimeWord_(s) {
  s = String(s || '');
  return /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Utilities.base64Encode(s, Utilities.Charset.UTF_8) + '?=';
}

function threadedSend_(original, to, subject, body) {
  var id = String(original.getHeader('Message-ID') || '').trim();
  if (!/^<[^<>\s]+>$/.test(id)) return null;
  var subj = 'Re: ' + subject.replace(/^((re|following up):\s*)+/i, '');
  var mime = [
    'From: ' + mimeWord_(SENDER_NAME) + ' <' + me_() + '>',
    'To: ' + to,
    'Subject: ' + mimeWord_(subj),
    'In-Reply-To: ' + id,
    'References: ' + id,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Utilities.base64Encode(body, Utilities.Charset.UTF_8).replace(/(.{76})/g, '$1\r\n'),
  ].join('\r\n');
  var raw = Utilities.base64EncodeWebSafe(mime, Utilities.Charset.UTF_8);
  var sent = Gmail.Users.Messages.send({ raw: raw, threadId: original.getThread().getId() }, 'me');
  return sent && sent.id ? sent : null;
}

// ---------------------------------------------------------------------------
// draft: a reply draft for the founder to read and send himself

function draft_(req) {
  var threadId = String(req.threadId || '');
  var to = String(req.to || '').trim().toLowerCase();
  var body = String(req.body || '');
  if (!/^[0-9a-f]{10,24}$/i.test(threadId)) return { ok: false, error: 'bad thread' };
  if (!/^[^\s@<>",;:()]+@[^\s@<>",;:()]+\.[a-z]{2,}$/.test(to)) return { ok: false, error: 'bad address' };
  var me = me_();
  if (to === me || to.split('@')[1] === me.split('@')[1]) return { ok: false, error: 'refusing to draft to the own domain' };
  if (body.length < 20 || body.length > 8000) return { ok: false, error: 'bad body length' };
  var thread;
  try { thread = GmailApp.getThreadById(threadId); } catch (err) { thread = null; }
  if (!thread) return { ok: false, error: 'thread not found' };
  // Reply to their newest message in the thread: a draft only ever answers someone who wrote to us.
  var msgs = thread.getMessages();
  var theirs = null;
  for (var i = msgs.length - 1; i >= 0; i--) {
    if (addr_(msgs[i].getFrom()) === to) { theirs = msgs[i]; break; }
  }
  if (!theirs) return { ok: false, error: 'no message from them in that thread' };
  // One draft per thread: if one is already waiting (ours or one the founder started), leave it alone.
  var drafts = GmailApp.getDrafts();
  for (var j = 0; j < drafts.length; j++) {
    try {
      if (drafts[j].getMessage().getThread().getId() === threadId) return { ok: true, existing: true, draft_id: drafts[j].getId() };
    } catch (err) { /* a draft that vanished meanwhile */ }
  }
  var opts = { name: SENDER_NAME };
  var a = req.attachment;
  if (a && a.b64) {
    var bytes = Utilities.base64Decode(String(a.b64));
    if (bytes.length > 8 * 1024 * 1024) return { ok: false, error: 'attachment too large' };
    var file = String(a.name || '').replace(/[^\w &'().,-]+/g, ' ').replace(/^[.\s]+/, '').replace(/\s+/g, ' ').trim().slice(0, 90) || 'write-up.pdf';
    if (!/\.pdf$/i.test(file)) file += '.pdf';
    opts.attachments = [Utilities.newBlob(bytes, 'application/pdf', file)];
  }
  var d = theirs.createDraftReply(body, opts);
  var m = d.getMessage();
  return { ok: true, draft_id: d.getId(), message_id: m.getId(), thread_id: m.getThread().getId(), to: m.getTo() };
}

// ---------------------------------------------------------------------------
// poll: replies and bounces

// The reply without the quoted email under it.
function stripQuoted_(text) {
  var lines = String(text || '').replace(/\r/g, '').split('\n');
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (/^\s*>/.test(line) || /^\s*On .{5,120}wrote:\s*$/i.test(line) || /^\s*-{2,}\s*Original Message\s*-{2,}/i.test(line) || (/^\s*From:\s.+/.test(line) && out.length)) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

function isAuto_(m) {
  var subject = String(m.getSubject() || '').replace(/[\u2018\u2019]/g, "'");
  if (/^\s*(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|away from|vacation|undeliverable)/i.test(subject)) return true;
  // "We received your message" autoresponders (the Worker's autoReplyKind in src/outbox-rules.js reads the same signs).
  if (/^\s*(we('ve| have)? received your|thank(s| you) for (contacting|reaching out|your (message|e-?mail|inquiry))|(your )?(message|request|inquiry) (has been )?received)/i.test(subject)) return true;
  if (autoHeaders_(m).auto) return true;
  return ackSignals_(subject + '\n' + stripQuoted_(m.getPlainBody()).slice(0, 1500)) >= 2;
}

// The automatic-mail headers, read once per message: auto (Auto-Submitted, X-Autoreply, X-Autorespond,
// Precedence: auto_reply) and the raw lines found, which the Worker weighs (Precedence: bulk is weak on its own).
function autoHeaders_(m) {
  try {
    var raw = m.getRawContent();
    var head = raw.slice(0, Math.max(0, raw.search(/\r?\n\r?\n/)) || 6000).slice(0, 8000);
    var lines = head.match(/^(auto-submitted|x-autoreply|x-autorespond|precedence):[^\r\n]*/gim) || [];
    var auto = lines.some(function (l) { return /^(auto-submitted:\s*auto-(replied|generated)|x-autoreply:|x-autorespond:|precedence:\s*auto_reply)/i.test(l); });
    return { auto: auto, lines: lines.join('\n').slice(0, 400) };
  } catch (err) {
    return { auto: false, lines: '' };
  }
}

function ackSignals_(t) {
  t = String(t || '').replace(/[\u2018\u2019]/g, "'");
  return [
    /\b(we'?ve|we have|we) (received|got) your (message|e-?mail|inquiry|enquiry|request|note|submission)\b/i,
    /\b(your|this) (message|e-?mail|inquiry|enquiry|request|submission) has been received\b/i,
    /\bthank(s| you) for (contacting|reaching out|emailing|writing to|your (message|e-?mail|inquiry|enquiry))\b/i,
    /\bthis is an? (automated|automatic|auto-generated) (response|reply|message|confirmation|e-?mail)\b/i,
    /\b(do not|don'?t|please do not) reply to this (message|e-?mail)\b|\bthis (inbox|mailbox) is not monitored\b/i,
    /\b(we|our team|someone|a member of our team|one of our team members)( will|'ll) (get back|respond|reply|be in touch|follow up|contact you|review (it|your))/i,
    /\bplease allow (up to )?\d+ (business )?(hours|days)\b|\bwithin (24|48|72) (business )?hours\b/i
  ].filter(function (re) { return re.test(t); }).length;
}

// A bounce notice's failed recipient and reason, or null if the text isn't a permanent failure.
function parseBounce_(text, me) {
  var t = String(text || '');
  if (/(will (keep )?(retry|trying)|temporary problem|delivery incomplete|delayed)/i.test(t)) return null;
  // "Message blocked" / "Message not delivered" (Gmail's wording, 2026-12-12) and a DSN's "Action: failed"
  // (the final report after any retries) are permanent too; a "will retry" notice says "Action: delayed".
  if (!/(wasn'?t delivered|was not delivered|couldn'?t be delivered|could not be delivered|message not delivered|message blocked|has been blocked|delivery (has )?failed|delivery to the following recipients? failed|failed permanently|undeliverable|address not found|user unknown|mailbox unavailable|no such user|5\.1\.1|^\s*Action:\s*failed\b)/im.test(t)) return null;
  var m = /Final-Recipient:\s*rfc822;\s*([^\s<>]+@[^\s<>]+)/i.exec(t)
    || /wasn'?t delivered to\s+<?([^\s<>]+@[^\s<>]+)>?/i.exec(t)
    || /delivery to the following recipients? failed[^\n]*\n+\s*<?([^\s<>]+@[^\s<>]+)>?/i.exec(t)
    || /<([^\s<>]+@[^\s<>]+)>/.exec(t);
  if (!m) return null;
  var to = m[1].replace(/[.,;:)]+$/, '').toLowerCase();
  if (to === me) return null;
  var why = /(because[^\n.]{0,160}|The response (from the remote server )?was:\s*\n?\s*[^\n]{0,160}|Diagnostic-Code:[^\n]{0,160})/i.exec(t);
  return { to: to, reason: (why ? why[0] : '').replace(/\s+/g, ' ').trim().slice(0, 200) };
}

function poll_(req) {
  var me = me_();
  var since = req.since ? new Date(req.since).getTime() : NaN;
  if (isNaN(since)) since = Date.now() - 24 * 3600 * 1000;
  var events = [];
  var seen = {};
  var threads = [];
  var label = GmailApp.getUserLabelByName(LABEL);
  if (label) threads = threads.concat(label.getThreads(0, 60));
  var watch = (req.watch || []).filter(function (a) { return /^[^\s@<>",;:()]+@[^\s@<>",;:()]+\.[a-z]{2,}$/.test(a); }).slice(0, 100);
  for (var i = 0; i < watch.length; i += 12) {
    threads = threads.concat(GmailApp.search('from:(' + watch.slice(i, i + 12).join(' OR ') + ') newer_than:30d', 0, 30));
  }
  var watchForms = Array.isArray(req.watchForms) ? req.watchForms.slice(0, 150) : [];
  var domains = [], codes = [];
  watchForms.forEach(function (form) {
    if (!form) return;
    if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(form.domain || '')) domains.push(form.domain);
    if (/^[a-z2-9]{6}$/.test(form.code || '')) codes.push('"mobiusintegration.com/r/' + form.code + '"');
  });
  for (var j = 0; j < domains.length; j += 12) {
    threads = threads.concat(GmailApp.search('from:(' + domains.slice(j, j + 12).join(' OR ') + ') newer_than:30d', 0, 30));
  }
  for (var k = 0; k < codes.length; k += 12) {
    threads = threads.concat(GmailApp.search('{' + codes.slice(k, k + 12).join(' ') + '} newer_than:30d', 0, 30));
  }
  threads.forEach(function (th) {
    if (th.getLastMessageDate().getTime() <= since) return;
    th.getMessages().forEach(function (m) {
      var id = m.getId();
      if (m.getDate().getTime() <= since || seen[id]) return;
      var from = addr_(m.getFrom());
      if (from === me || isBounceSender_(from)) return;
      seen[id] = true;
      var body = m.getPlainBody();
      var links = Array.from(new Set((body.match(/(?:^|[\s<("'\[])(?:https?:\/\/)?mobiusintegration\.com\/r\/[a-z2-9]{6}\b/gi) || [])
        .map(function (url) { return url.slice(-6).toLowerCase(); })));
      events.push({ type: 'reply', id: id, thread_id: th.getId(), from: from, from_name: name_(m.getFrom()), subject: m.getSubject(), date: m.getDate().toISOString(), text: stripQuoted_(body).slice(0, 600), auto: isAuto_(m), headers: autoHeaders_(m).lines, form_code: links.length === 1 ? links[0] : null });
    });
  });
  GmailApp.search('from:(mailer-daemon OR postmaster) newer_than:7d', 0, 30).forEach(function (th) {
    th.getMessages().forEach(function (m) {
      var id = m.getId();
      if (m.getDate().getTime() <= since || seen[id]) return;
      var b = parseBounce_(m.getPlainBody(), me);
      if (b) { seen[id] = true; events.push({ type: 'bounce', id: id, to: b.to, reason: b.reason, date: m.getDate().toISOString() }); }
    });
  });
  return { ok: true, events: events, now: new Date().toISOString(), me: me };
}

// ---------------------------------------------------------------------------
// trash_bounces / list_bounces: clear logged bounce notices out of the inbox (2026-12-12)
//
// trash_bounces { bounces: [{ id, to }] }: the Worker sends these only after it has written each bounce
// to its database. Each message is checked again here, whatever the caller says: it must come from a
// mail server's bounce address (mailer-daemon@ or postmaster@), not from this mailbox, and read as a
// permanent failure for exactly that recipient. Only then is that one message moved to Trash
// (GmailMessage.moveToTrash: recoverable for 30 days). The thread is never touched, so the founder's
// sent email stays. A "will retry" notice for the same recipient, earlier in that thread, is trashed with
// it, since the final bounce settles it; a "will retry" notice on its own is never trashed.

var TRASH_MAX = 50;
var TEMP_BOUNCE = /(will (keep )?(retry|trying)|temporary problem|delivery incomplete|delayed)/i;

// From a mail server's bounce address (Gmail's "Mail Delivery Subsystem" is mailer-daemon@googlemail.com).
// The display name alone doesn't count: anyone can call themselves "Mail Delivery Subsystem".
function bounceFrom_(m, me) {
  var a = addr_(m.getFrom());
  return !!a && a !== me && isBounceSender_(a);
}

function trashBounces_(req) {
  var me = me_();
  var list = Array.isArray(req.bounces) ? req.bounces.slice(0, TRASH_MAX) : [];
  var results = [];
  var trashed = 0, notices = 0;
  list.forEach(function (b) {
    var id = String((b && b.id) || '');
    var to = String((b && b.to) || '').trim().toLowerCase();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !/^[^\s@<>]+@[^\s@<>]+$/.test(to)) { results.push({ id: id, status: 'refused', why: 'bad id or address' }); return; }
    var m;
    try { m = GmailApp.getMessageById(id); } catch (err) { m = null; }
    if (!m) { results.push({ id: id, status: 'missing' }); return; }
    if (m.isInTrash()) { results.push({ id: id, status: 'already' }); return; }
    if (!bounceFrom_(m, me)) { results.push({ id: id, status: 'refused', why: 'not from a mail server' }); return; }
    var body = m.getPlainBody();
    var parsed = parseBounce_(body, me);
    if (!parsed) { results.push({ id: id, status: 'refused', why: 'not a permanent bounce' }); return; }
    if (parsed.to !== to) { results.push({ id: id, status: 'refused', why: 'different recipient' }); return; }
    m.moveToTrash();
    trashed++;
    // Earlier "will retry" notices for the same recipient in this thread are settled by this bounce.
    var when = m.getDate().getTime();
    m.getThread().getMessages().forEach(function (o) {
      if (o.getId() === id || o.isInTrash() || o.getDate().getTime() > when || !bounceFrom_(o, me)) return;
      var t = o.getPlainBody();
      if (TEMP_BOUNCE.test(t) && t.toLowerCase().indexOf(to) !== -1) { o.moveToTrash(); notices++; }
    });
    results.push({ id: id, status: 'trashed' });
  });
  return { ok: true, results: results, trashed: trashed, notices: notices };
}

// list_bounces { days? }: permanent bounce notices still in the inbox (read only), newest first.
function listBounces_(req) {
  var me = me_();
  var days = Math.max(1, Math.min(90, Math.floor(Number(req.days) || 60)));
  var out = [];
  GmailApp.search('in:inbox from:(mailer-daemon OR postmaster) newer_than:' + days + 'd', 0, 100).forEach(function (th) {
    th.getMessages().forEach(function (m) {
      if (out.length >= 200 || m.isInTrash() || !m.isInInbox() || !bounceFrom_(m, me)) return;
      var b = parseBounce_(m.getPlainBody(), me);
      if (b) out.push({ id: m.getId(), to: b.to, reason: b.reason, date: m.getDate().toISOString(), thread_id: th.getId() });
    });
  });
  return { ok: true, bounces: out };
}

// ---------------------------------------------------------------------------
// recent: read-only access to this mailbox (2026-12-10)
//
// Request: { action: 'recent', token, since?, query?, max?, includeSpamTrash? }
//   since   ISO date or time; only messages at or after it (default: the last 24 hours)
//   query   an optional Gmail search, e.g. 'from:someone@example.com' or 'in:sent'
//   max     threads to return, 1 to 100 (default 25), newest first
// Spam and trash are left out unless includeSpamTrash is true.

function readAuthorized_(token) {
  var want = PropertiesService.getScriptProperties().getProperty('READ_TOKEN_SHA256');
  if (!want || !/^[0-9a-f]{64}$/.test(want)) return false;
  return typeof token === 'string' && token.length >= 32 && sha256Hex_(token) === want;
}

function recent_(req) {
  var since = req.since ? new Date(req.since).getTime() : Date.now() - 24 * 3600 * 1000;
  if (isNaN(since)) return { ok: false, error: 'bad since' };
  var max = Math.floor(Number(req.max) || 25);
  max = Math.max(1, Math.min(READ_MAX_THREADS, max));
  var query = String(req.query || '').replace(/[\r\n]+/g, ' ').trim();
  if (query.length > 500) return { ok: false, error: 'query too long' };
  // Gmail's after: takes seconds; it can land up to a day early, so messages are filtered by date below too.
  var q = (query ? '(' + query + ') ' : '') + 'after:' + Math.floor(since / 1000);
  q += req.includeSpamTrash === true ? ' in:anywhere' : ' -in:spam -in:trash';
  var threads = GmailApp.search(q, 0, max);
  var out = [];
  var total = 0;
  var capped = false;
  for (var i = 0; i < threads.length && !capped; i++) {
    var th = threads[i];
    var labels = th.getLabels().map(function (l) { return l.getName(); });
    if (th.isInInbox()) labels.unshift('INBOX');
    if (th.isUnread()) labels.push('UNREAD');
    if (th.hasStarredMessages()) labels.push('STARRED');
    if (th.isImportant()) labels.push('IMPORTANT');
    var messages = [];
    var msgs = th.getMessages();
    for (var j = 0; j < msgs.length; j++) {
      var m = msgs[j];
      if (m.getDate().getTime() < since) continue;
      if (req.includeSpamTrash !== true && m.isInTrash()) continue;
      if (total >= READ_MAX_MESSAGES) { capped = true; break; }
      total++;
      var body = String(m.getPlainBody() || '');
      messages.push({
        id: m.getId(),
        from: m.getFrom(),
        to: m.getTo(),
        cc: m.getCc(),
        date: m.getDate().toISOString(),
        subject: m.getSubject(),
        unread: m.isUnread(),
        snippet: body.replace(/\s+/g, ' ').trim().slice(0, 200),
        body: body.slice(0, READ_BODY_CHARS),
        truncated: body.length > READ_BODY_CHARS,
      });
    }
    if (!messages.length) continue;
    out.push({ thread_id: th.getId(), subject: th.getFirstMessageSubject(), last_date: th.getLastMessageDate().toISOString(), labels: labels, messages: messages });
  }
  return { ok: true, me: me_(), now: new Date().toISOString(), query: q, threads: out, more: threads.length >= max || capped };
}
