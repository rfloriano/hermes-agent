import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// bridge.js is a module with side-effects (starts HTTP server) when run as
// main. We import only the named exports we need. The server startup is guarded
// by an import.meta.url check in bridge.js so importing it here is safe.
import { OBSERVE_NON_SELF, parseObserveNonSelf, processIncoming, recordHermesSend, markRecentHermesSendForChat, getUnreadKeysForChat, drainUnreadKeysForChat, computeTypingSeconds, formatOutgoingMessage } from './bridge.js';

const BRIDGE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bridge.js');

test('WHATSAPP_OBSERVE_NON_SELF defaults to false', () => {
  // OBSERVE_NON_SELF is the module-level constant evaluated at import time.
  // In this test process the env var is not set, so it should be false.
  assert.equal(typeof OBSERVE_NON_SELF, 'boolean');
  assert.equal(OBSERVE_NON_SELF, false);
});

test('parseObserveNonSelf returns false for absent/empty values', () => {
  assert.equal(parseObserveNonSelf(undefined), false);
  assert.equal(parseObserveNonSelf(''), false);
  assert.equal(parseObserveNonSelf('false'), false);
  assert.equal(parseObserveNonSelf('FALSE'), false);
  assert.equal(parseObserveNonSelf('0'), false);
});

test('parseObserveNonSelf returns true when value is "true"', () => {
  assert.equal(parseObserveNonSelf('true'), true);
  assert.equal(parseObserveNonSelf('TRUE'), true);
  assert.equal(parseObserveNonSelf('True'), true);
});

test('OBSERVE_NON_SELF is true when WHATSAPP_OBSERVE_NON_SELF=true (env→constant wiring)', () => {
  // ESM modules cache once per process, so we verify the env-var wiring
  // by spawning a fresh node process with the env set.
  const script = `import('${BRIDGE_PATH}').then(m => process.exit(m.OBSERVE_NON_SELF ? 0 : 1)).catch(e => { console.error(e); process.exit(2); });`;
  const result = execFileSync('node', ['--input-type=module', '-e', script], {
    env: { ...process.env, WHATSAPP_OBSERVE_NON_SELF: 'true' },
    encoding: 'utf8',
  });
  // execFileSync throws on non-zero exit, so reaching this line means exit 0.
  assert.ok(true, 'child process exited 0 indicating OBSERVE_NON_SELF was true');
});

// --- Task 2: processIncoming tests ---

test('self-chat mode drops non-self DM when observeNonSelf=false', () => {
  const result = processIncoming({
    key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: false, id: 'M1' },
    pushName: 'Carol',
    message: { conversation: 'hi' },
    messageTimestamp: 1716000000,
  }, { mode: 'self-chat', observeNonSelf: false });
  assert.equal(result.action, 'ignore');
  assert.equal(result.reason, 'self_chat_mode_rejects_non_self');
});

test('self-chat mode forwards non-self DM with observe_only when observeNonSelf=true', () => {
  const result = processIncoming({
    key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: false, id: 'M1' },
    pushName: 'Carol',
    message: { conversation: 'hi' },
    messageTimestamp: 1716000000,
  }, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(result.action, 'forward');
  assert.equal(result.payload.observe_only, true);
  assert.equal(result.payload.body, 'hi');
});

test('groups are forwarded with observe_only and isGroup=true', () => {
  const result = processIncoming({
    key: { remoteJid: '120363@g.us', fromMe: false, id: 'M2', participant: '15551234567@s.whatsapp.net' },
    pushName: 'Mom',
    message: { conversation: 'family dinner sunday?' },
    messageTimestamp: 1716000010,
  }, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(result.action, 'forward');
  assert.equal(result.payload.observe_only, true);
  assert.equal(result.payload.isGroup, true);
});

test('status broadcasts stay rejected even with observeNonSelf=true', () => {
  const result = processIncoming({
    key: { remoteJid: 'status@broadcast', fromMe: false, id: 'M3' },
    message: { conversation: 'x' },
    messageTimestamp: 1716000020,
  }, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(result.action, 'ignore');
});

test('self-chat reply path: fromMe DM in self-chat forwards without observe_only (regression guard)', () => {
  // The user's own self-chat message — the channel where they talk to the
  // bot via WhatsApp. This MUST continue to forward as today; observe_only
  // must be absent so the agent runs (not treated as observation).
  const result = processIncoming({
    key: { remoteJid: '15557654321@s.whatsapp.net', fromMe: true, id: 'SELF-1' },
    pushName: 'Owner',
    message: { conversation: '/status' },
    messageTimestamp: 1716000030,
  }, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(result.action, 'forward');
  assert.notEqual(result.payload.observe_only, true);
});

// --- Task 3: hermes_origin tagging tests ---

test('outbound sent via bridge is tagged hermes_origin on upsert', () => {
  recordHermesSend('15550000001@s.whatsapp.net', 'HERMES-MSG-1');
  const result = processIncoming({
    key: { remoteJid: '15550000001@s.whatsapp.net', fromMe: true, id: 'HERMES-MSG-1' },
    message: { conversation: 'reply from bot' },
    messageTimestamp: 1716000050,
  }, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(result.action, 'forward');
  assert.equal(result.payload.hermes_origin, true);
});

test('outbound that does not match a recent hermes send is not tagged', () => {
  const result = processIncoming({
    key: { remoteJid: '15550000002@s.whatsapp.net', fromMe: true, id: 'PHONE-MSG-1' },
    message: { conversation: 'typed manually from the phone' },
    messageTimestamp: 1716000060,
  }, { mode: 'self-chat', observeNonSelf: true });
  // Forward (self-chat fromMe path), but hermes_origin should be falsy.
  assert.equal(result.action, 'forward');
  assert.notEqual(result.payload.hermes_origin, true);
});

test('fallback tags hermes_origin via recentlySent timestamp window', () => {
  markRecentHermesSendForChat('15550000003@s.whatsapp.net', Date.now());
  const result = processIncoming({
    key: { remoteJid: '15550000003@s.whatsapp.net', fromMe: true, id: 'UNKNOWN-ID' },
    message: { conversation: 'late ack' },
    messageTimestamp: Math.floor(Date.now() / 1000),
  }, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(result.payload.hermes_origin, true);
});

// --- Task 4: Per-chat unread-keys queue ---

test('observed inbound DM appends key to unread queue', () => {
  // Use unique chatId to avoid state leakage.
  const chatId = '15550000010@s.whatsapp.net';
  processIncoming({
    key: { remoteJid: chatId, fromMe: false, id: 'M1-task4a' },
    message: { conversation: 'hi' },
    messageTimestamp: 1716000000,
  }, { mode: 'self-chat', observeNonSelf: true });

  const keys = getUnreadKeysForChat(chatId);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].id, 'M1-task4a');
});

test('drainUnreadKeysForChat empties the queue', () => {
  const chatId = '15550000011@s.whatsapp.net';
  processIncoming({
    key: { remoteJid: chatId, fromMe: false, id: 'M1-task4b' },
    message: { conversation: 'hi' },
    messageTimestamp: 1716000000,
  }, { mode: 'self-chat', observeNonSelf: true });

  const drained = drainUnreadKeysForChat(chatId);
  assert.equal(drained.length, 1);
  const second = drainUnreadKeysForChat(chatId);
  assert.equal(second.length, 0);
});

test('non-self group message also appends to unread queue', () => {
  const chatId = '120363-task4c@g.us';
  processIncoming({
    key: { remoteJid: chatId, fromMe: false, id: 'GM1-task4c', participant: '15551234567@s.whatsapp.net' },
    message: { conversation: 'hi family' },
    messageTimestamp: 1716000010,
  }, { mode: 'self-chat', observeNonSelf: true });
  const keys = getUnreadKeysForChat(chatId);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].participant, '15551234567@s.whatsapp.net');
});

test('outbound (fromMe) does NOT append to unread queue', () => {
  const chatId = '15550000013@s.whatsapp.net';
  processIncoming({
    key: { remoteJid: chatId, fromMe: true, id: 'OUT-1' },
    message: { conversation: 'mine' },
    messageTimestamp: 1716000020,
  }, { mode: 'self-chat', observeNonSelf: true });
  const keys = getUnreadKeysForChat(chatId);
  assert.equal(keys.length, 0);
});

// --- Task 5: computeTypingSeconds ---

test('typing duration scales with message length within bounds', () => {
  assert.equal(computeTypingSeconds('hi'),  1);            // floor (2/15 < 1)
  assert.equal(computeTypingSeconds('a'.repeat(75)), 5);   // 75/15 = 5
  assert.equal(computeTypingSeconds('a'.repeat(300)), 8);  // ceiling
});

test('computeTypingSeconds respects custom config', () => {
  assert.equal(
    computeTypingSeconds('a'.repeat(40), { charsPerSecond: 10, min: 2, max: 5 }),
    4,
  );
});

test('computeTypingSeconds handles empty/null gracefully', () => {
  assert.equal(computeTypingSeconds(''), 1);    // floor
  assert.equal(computeTypingSeconds(null), 1);  // floor
});

// --- Task 6: stealth invariant — markOnlineOnConnect must stay false ---

test('makeWASocket call includes markOnlineOnConnect: false (stealth invariant)', () => {
  // Static-source check: if a refactor accidentally removes this option,
  // the bridge would silently start announcing "online" to senders on connect.
  // This guard fails loud rather than letting that regression land.
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /markOnlineOnConnect:\s*false/);
});

// --- prefix_override: formatOutgoingMessage tests ---

test('formatOutgoingMessage with prefixOverride="" returns raw message in self-chat mode', () => {
  // Empty string override suppresses the default REPLY_PREFIX entirely.
  assert.equal(formatOutgoingMessage('hi', { prefixOverride: '' }, 'self-chat'), 'hi');
});

test('formatOutgoingMessage with no opts uses default REPLY_PREFIX in self-chat mode', () => {
  // When no prefixOverride is supplied the default prefix must be prepended.
  const DEFAULT_REPLY_PREFIX = '☤ *Hermes Agent*\n────────────\n';
  assert.equal(
    formatOutgoingMessage('hi', {}, 'self-chat'),
    `${DEFAULT_REPLY_PREFIX}hi`,
  );
});

test('formatOutgoingMessage with prefixOverride="[via bot] " uses custom prefix', () => {
  assert.equal(
    formatOutgoingMessage('hi', { prefixOverride: '[via bot] ' }, 'self-chat'),
    '[via bot] hi',
  );
});

// --- /mark-read endpoint: source-level sanity ---

test('bridge.js exposes a /mark-read endpoint', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  // Endpoint declared.
  assert.match(src, /app\.post\(['"]\/mark-read['"]/);
  // Drains the unread keys via the existing helper.
  assert.match(src, /drainUnreadKeysForChat\(chatId\)/);
  // Calls sock.readMessages with the drained keys.
  assert.match(src, /sock\.readMessages\(keys\)/);
});

// --- /backfill endpoint: source-level sanity ---

test('bridge.js exposes a /backfill endpoint', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /app\.post\(['"]\/backfill['"]/);
});

test('/backfill handler validates chatId — missing chatId triggers 400 response', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  // Guard: the handler must check for chatId and return a 400.
  assert.match(src, /chatId is required/);
  assert.match(src, /status\(400\)/);
});

test('/backfill handler uses sock.fetchMessageHistory', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /sock\.fetchMessageHistory\(/);
});

test('/backfill handler waits for messaging-history.set event', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /messaging-history\.set/);
});

test('/backfill returns timeout error on slow WhatsApp response', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /timeout/);
  assert.match(src, /success:\s*false/);
});

test('buildBackfillRecord extracts text and kind (source-level)', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  // The helper function must exist.
  assert.match(src, /function buildBackfillRecord/);
  // It must call extractText for body extraction.
  assert.match(src, /extractText\(msg\)/);
  // It must set kind for media types.
  assert.match(src, /imageMessage.*kind.*image|kind.*image.*imageMessage/s);
});


// --- reconnect backoff wiring: source-level sanity ---
//
// reconnect_policy.test.mjs proves the decision logic. These prove bridge.js
// actually USES it -- the policy being correct is worthless if the socket
// handler still hardcodes a 3s retry, or if the give-up branch does nothing.
//
// Assertions are deliberately token-based rather than exact-call-shape
// regexes: `npm run fix` reflows this file, and a wiring test that breaks on
// whitespace teaches people to delete wiring tests.

/**
 * Slice out one branch of the connection-close handler so assertions are
 * scoped to it. Matching against the whole file is how the earlier version of
 * `keeps 401 -> exit` passed while asserting nothing: `process.exit(1)` was
 * already present for the 401 path, so the STOP branch could have been empty.
 */
function closeBranchSource(src, actionConst) {
  const start = src.indexOf(`decision.action === DisconnectAction.${actionConst}`);
  assert.ok(start > -1, `${actionConst} branch not found in bridge.js`);
  const rest = src.slice(start);
  // Branches are separated by `} else if (` / `} else {` at the same depth.
  const end = rest.search(/\n\s*\} else[\s{]/);
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * Same idea as closeBranchSource, applied to the sustained-connection timer:
 * return only what runs INSIDE the setTimeout callback.
 *
 * Scoping matters for exactly the reason it did in the STOP branch. Asserting
 * that `setTimeout` and the reset statements both merely *exist somewhere* is
 * satisfied by a build that keeps the timer but performs the resets eagerly on
 * 'open' -- which is precisely the flap bug this timer exists to prevent (a
 * socket accepted and instantly dropped resets the schedule forever).
 */
function sustainedResetCallbackSource(src) {
  const start = src.indexOf('sustainedConnectionTimer = setTimeout(() =>');
  assert.ok(start > -1, 'sustained-connection timer not found in bridge.js');
  const rest = src.slice(start);
  const end = rest.indexOf('SUSTAINED_CONNECTION_MS)');
  assert.ok(end > -1, 'could not delimit the sustained-connection timer callback');
  return rest.slice(0, end);
}

test('bridge.js delegates disconnect handling to reconnect_policy', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /from '\.\/reconnect_policy\.js'/);
  assert.match(src, /decideReconnect\(/);
  assert.match(src, /classifyDisconnect\(/);
  // The scheduled delay must come from the decision, not a literal.
  assert.match(src, /scheduleReconnect\(decision\.delayMs\)/);
});

test('REGRESSION: the unconditional 3s retry is gone from bridge.js', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.doesNotMatch(
    src,
    /scheduleReconnect\(reason === 515 \? 1000 : 3000\)/,
    'the fixed 3s retry that caused the 2026-07-28 outage must not come back',
  );
  // Both call forms are covered on purpose: the reschedule went through
  // setTimeout(startSocket, …) before 0.20 and through upstream's
  // scheduleReconnect() after it. Guarding only the current one would let a
  // literal delay return under the other name without failing anything.
  assert.doesNotMatch(
    src,
    /setTimeout\(startSocket,\s*\d+\)/,
    'reconnect delay must always come from the backoff policy',
  );
  // Non-zero literals only: scheduleReconnect(0) is the initial connect, which
  // is not a retry-after-failure and so has no backoff decision behind it.
  assert.doesNotMatch(
    src,
    /scheduleReconnect\(\s*[1-9]\d*\s*\)/,
    'reconnect delay must always come from the backoff policy',
  );
});

test('CRITICAL: the STOP branch exits the process', () => {
  // Giving up is only recoverable because the process exits: nothing polls
  // /health outside connect(), and /messages answers 200 [] whatever the
  // connection state, so a bridge that gave up while staying alive would
  // leave the gateway believing WhatsApp was connected indefinitely.
  // _check_managed_bridge_exit() watches the PROCESS, once per second.
  const branch = closeBranchSource(readFileSync(BRIDGE_PATH, 'utf8'), 'STOP');
  assert.match(
    branch,
    /process\.exit\(1\)/,
    'STOP must exit non-zero -- it is the only signal the gateway can observe',
  );
});

test('the EXIT branch (401) still exits the process', () => {
  const branch = closeBranchSource(readFileSync(BRIDGE_PATH, 'utf8'), 'EXIT');
  assert.match(branch, /process\.exit\(1\)/);
});

test('the RETRY path schedules rather than exits', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  // The final `else` of the close handler is the retry path; it must schedule.
  assert.match(src, /scheduleReconnect\(decision\.delayMs\)/);
});

test('REGRESSION: attempt budgets are per disconnect class, not global', () => {
  // A single shared counter let 5 unrelated failures exhaust the budget for
  // the post-QR-scan 515, killing pairing right after the phone reports
  // success.
  //
  // This is the real guard for that bug. The pure-policy suite cannot catch
  // it -- reconnect_policy.js is handed an `attempt` number and cannot know
  // how the caller derived it -- so the assertion has to be about how
  // bridge.js counts.
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /reconnectAttemptsByClass/);
  assert.match(
    src,
    /attempt:\s*reconnectAttemptsByClass\[disconnectClass\]/,
    'the attempt passed to decideReconnect must come from the per-class counter',
  );
});

test('the budget resets only after a sustained connection', () => {
  // Resetting on any 'open' let a flapping socket restart the schedule every
  // few seconds and never deplete the budget: measured at 266 sockets and
  // still going, where the fixed build stops after 11.
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /SUSTAINED_CONNECTION_MS/);
  assert.match(src, /sustainedConnectionTimer = setTimeout\(/);
  // ...and a close must cancel a pending reset.
  assert.match(src, /clearTimeout\(sustainedConnectionTimer\)/);

  // The load-bearing part: the reset must happen INSIDE the timer callback.
  // Keeping the timer but hoisting the resets out of it restores the flap bug
  // while leaving every token above present.
  const callback = sustainedResetCallbackSource(src);
  assert.match(
    callback,
    /reconnectAttemptsByClass = Object\.create\(null\)/,
    'budgets must be cleared inside the sustained-connection timer, not on open',
  );
  assert.match(
    callback,
    /reconnectAttemptsTotal = 0/,
    'the total counter must reset inside the timer too',
  );
});

test('bridge.js preserves the pairing events through the new paths', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /emitPairEvent\(\{ event: 'error', error: 'logged_out', reason \}\)/);
  assert.match(src, /emitPairEvent\(\{ event: 'disconnected', reason \}\)/);
  assert.match(src, /emitPairEvent\(\{ event: 'error', error: 'reconnect_gave_up', reason \}\)/);
});

test('/health surfaces reconnect state', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf8');
  assert.match(src, /reconnectAttempts:\s*reconnectAttemptsTotal/);
  assert.match(src, /reconnectAttemptsByClass:/);
});


// --- the owner's own DMs outside the self-chat --------------------------------
//
// Upstream's self-chat rule drops a fromMe DM whose chat is not the owner's own.
// With the watcher on, that left the archive with inbound messages only, and an
// engagement never learned that the owner had answered by hand.

const ownDmToContact = {
  key: { remoteJid: '5511999990000@s.whatsapp.net', fromMe: true, id: 'OWN-DM-1' },
  message: { conversation: 'respondendo eu mesmo' },
  messageTimestamp: 1,
};

test('own DM in someone else\'s chat is forwarded observe-only when the watcher observes', () => {
  const r = processIncoming(ownDmToContact, { mode: 'self-chat', observeNonSelf: true, isSelfChat: false });
  assert.equal(r.action, 'forward');
  assert.equal(r.payload.observe_only, true, 'bare, it would read as a self-chat prompt');
  assert.equal(r.payload.fromMe, true);
  assert.equal(r.payload.chatId, '5511999990000@s.whatsapp.net');
});

test('own DM in someone else\'s chat is still dropped without the watcher', () => {
  const r = processIncoming(ownDmToContact, { mode: 'self-chat', observeNonSelf: false, isSelfChat: false });
  assert.deepEqual(r, { action: 'ignore', reason: 'self_chat_mismatch' });
});

test('the owner\'s chat with themselves is still a prompt, never observe-only', () => {
  for (const isSelfChat of [true, undefined]) {
    const r = processIncoming(ownDmToContact, { mode: 'self-chat', observeNonSelf: true, isSelfChat });
    assert.equal(r.action, 'forward');
    assert.equal(r.payload.observe_only, undefined);
  }
});

test('the live handler marks an observed own message as fromMe', async () => {
  // The upsert handler is not unit-testable (it needs a socket), and it does not
  // go through processIncoming. On 2026-11-12 the first observed own DM reached
  // the archive as INBOUND because the forwarded event had no fromMe. Pin the
  // line that sets it, next to the observe_only tag.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./bridge.js', import.meta.url), 'utf-8');
  assert.match(src, /if \(observeOnly\) \{\s*event\.observe_only = true;[\s\S]{0,600}?if \(msg\.key\.fromMe\) event\.fromMe = true;/);
});

test('the socket accepts every history batch, FULL included', async () => {
  // Baileys 7 defaults to skipping FULL batches. Without this override a
  // Desktop relink returns about three months instead of years, silently.
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./bridge.js', import.meta.url), 'utf-8');
  assert.match(src, /syncFullHistory: true,[\s\S]{0,700}?shouldSyncHistoryMessage: \(\) => true,/);
});

// --- edited messages ---
//
// The parsing is unit-tested in bridge.native.test.mjs. What the upsert handler
// does with an edit is not unit-testable (it needs a socket), so the three
// decisions it makes are pinned at source level, like the fromMe line above.

const captionEditFromContact = {
  key: { remoteJid: '5511999990000@s.whatsapp.net', fromMe: false, id: 'EDIT1' },
  pushName: 'Guide',
  message: {
    protocolMessage: {
      key: { id: 'CARD1', remoteJid: '5511999990000@s.whatsapp.net', fromMe: false },
      type: 14,
      editedMessage: { imageMessage: { caption: 'Horário: *3:10 às 4:10 hrs*' } },
    },
  },
  messageTimestamp: 1,
};

test('an edit is routed like any message of its chat, with the edited text as its body', () => {
  const observed = processIncoming(captionEditFromContact, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(observed.action, 'forward');
  assert.equal(observed.payload.observe_only, true);
  assert.equal(observed.payload.body, 'Horário: *3:10 às 4:10 hrs*');
  // Without the watcher a contact's message is still dropped, edit or not.
  const dropped = processIncoming(captionEditFromContact, { mode: 'self-chat', observeNonSelf: false });
  assert.deepEqual(dropped, { action: 'ignore', reason: 'self_chat_mode_rejects_non_self' });
});

test('the live handler delivers an edit to the hooks only, never as a prompt', () => {
  // Bare, an edit in the owner's self-chat would run as a second prompt, and in
  // bot mode an allowlisted contact could re-prompt by editing an old message.
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  // (getIncomingEdit: a readable edit, or a secret-encrypted one that would
  // not decrypt. Both take this one path.)
  assert.match(src, /const edit = event\.isEdit \? getIncomingEdit\(msg\) : null;\s*if \(edit\) \{[\s\S]{0,3500}?observeOnly = true;\s*\}/);
  // ...and it is decided before the "empty" skip that used to swallow it.
  assert.ok(src.indexOf('const edit = event.isEdit ? getIncomingEdit(msg) : null;') < src.indexOf("reason: 'empty',"));
  // There is one edit path: nothing else in the handler asks whether a
  // message is an edit.
  assert.equal(src.match(/getIncomingEdit\(/g).length, 1);
});

test('the live handler drops the echo of an edit Hermes made to its own message', () => {
  // A streamed reply is one message edited as it grows; each of those edits
  // comes back as an upsert and must not be archived as a new message.
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /if \(msg\.key\.fromMe && recentlySentIds\.has\(edit\.targetId\)\) \{[\s\S]{0,300}?reason: 'agent_echo_edit'[\s\S]{0,200}?continue;/);
});

test('the live handler applies an edit only through the author check, with the real stores', () => {
  // applyIncomingEdit (unit-tested in bridge.native.test.mjs) is the only thing
  // that lets an edit change the message store or the quote cache. The handler
  // must call it with both stores, the chat, and the identity resolver, and
  // must not touch either store for an edit anywhere else.
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /const verdict = applyIncomingEdit\(\{\s*edit,\s*editMsg: msg,\s*chatId,\s*isGroup,\s*ownIds: botIds,\s*sameIdentity: sameWhatsAppIdentity,\s*messageStore,\s*quotedMediaCache,\s*\}\);/);
  assert.equal(src.match(/applyIncomingEdit\(/g).length, 1);
  assert.equal(src.includes('applyMessageEdit'), false, 'no path applies an edit without the check');
  assert.equal(src.includes('edit.targetId, {'), false, 'and none writes a cache entry for an edit target');
  // An ordinary message is remembered under its own id, with whose it is; an edit never is.
  assert.match(src, /if \(!edit\) \{[\s\S]{0,300}?messageStore\.remember\(msg\);[\s\S]{0,700}?quotedMediaCache\.remember\(chatId, msg\.key\.id, \{[\s\S]{0,200}?senderId,\s*fromMe: Boolean\(msg\.key\.fromMe\),/);
});

test('the live handler refuses an edit that is not its author\'s, and flags one it cannot check', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  // Known original, wrong author or chat: neither applied nor delivered.
  assert.match(src, /if \(!verdict\.ok && verdict\.reason !== 'unknown_original'\) \{[\s\S]{0,700}?continue;\s*\}/);
  // Unknown original: delivered to the hooks, saying the author was not verified.
  assert.match(src, /event\.editAuthorVerified = verdict\.ok;\s*observeOnly = true;/);
});

test('the identity comparison for edits is the allowlist\'s own phone/LID resolution', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /function sameWhatsAppIdentity\(a, b\) \{\s*const other = normalizeWhatsAppIdentifier\(b\);\s*return !!other && expandWhatsAppIdentifiers\(a, SESSION_DIR\)\.has\(other\);\s*\}/);
});

// --- secret-encrypted edits ---
//
// The decryption, its candidate order, the unreadable event and the debug
// capture are unit-tested in bridge.native.test.mjs, through a function that
// takes the handler's steps in the handler's order. These pin that the live
// handler does take them.

test('the live handler decrypts a secret-encrypted edit past the gates, into the one edit path', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  // The loop reads `msg`, which starts as the stanza received...
  assert.match(src, /for \(const received of messages\) \{\s*if \(!received\.message\) continue;[\s\S]{0,500}?let msg = received;/);
  // ...and becomes the decrypted stanza in exactly one place.
  assert.equal(src.match(/[^.\w]msg = /g).length, 2, 'declared once, replaced once');
  assert.match(src, /const secretEdit = getSecretMessageEdit\(msg\);\s*if \(secretEdit\) \{\s*const original = messageStore\.get\(secretEdit\.targetId\);\s*const attempt = decryptSecretMessageEdit\(\{\s*msg,\s*original,\s*ownId: sock\.user\?\.id,\s*ownLid: sock\.user\?\.lid,\s*decodeMessage: \(bytes\) => proto\.Message\.decode\(bytes\),[\s\S]{0,200}?alternateId: \(id\) => alternateWhatsAppId\(id, SESSION_DIR\),\s*\}\);/);
  assert.match(src, /if \(attempt\.ok\) \{\s*msg = attempt\.message;\s*\}/);
  assert.equal(src.match(/decryptSecretMessageEdit\(/g).length, 1);
  // After the mode, self-chat and allowlist gates, like any message of its
  // chat; before the event is built and before the edit path reads it.
  const at = src.indexOf('const secretEdit = getSecretMessageEdit(msg);');
  assert.ok(src.indexOf('if (!intakeAllowed) {') < at);
  assert.ok(src.indexOf("reason: 'self_chat_mode_rejects_non_self',", src.indexOf("sock.ev.on('messages.upsert'")) < at);
  assert.ok(at < src.indexOf('const event = await extractBridgeEvent({'));
  assert.ok(at < src.indexOf('const edit = event.isEdit ? getIncomingEdit(msg) : null;'));
});

test('the live handler delivers an edit it could not decrypt, and applies it to nothing', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  // Its body is empty by nature: the "empty" skip must let it through.
  assert.match(src, /if \(!event\.body && !event\.hasMedia && !event\.quotedMediaUrls\.length && !event\.editUnreadable\) \{[\s\S]{0,100}?reason: 'empty',/);
  // The handler never sets the flag itself: extractBridgeEvent does, from the
  // stanza, and applyIncomingEdit is what refuses to apply such an edit (both
  // unit-tested). The only other mention is a comment.
  assert.equal(src.match(/editUnreadable/g).length, 2);
  assert.equal(src.includes('editUnreadable ='), false);
  assert.equal(src.includes('editUnreadable:'), false);
});

test('the debug capture of an undecryptable edit is written only under WHATSAPP_DEBUG, beside the session', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /const SECRET_EDIT_DEBUG_FILE = path\.resolve\(SESSION_DIR, '\.\.', 'secret-edit-debug\.jsonl'\);/);
  // Built and written in one place: the failure branch, behind the switch
  // (the helper checks the switch again, and holds the 50-line cap).
  assert.match(src, /\} else if \(WHATSAPP_DEBUG\) \{\s*appendSecretEditCapture\(\{\s*enabled: WHATSAPP_DEBUG,\s*file: SECRET_EDIT_DEBUG_FILE,\s*record: buildSecretEditCapture\(\{ msg, original, ownId: sock\.user\?\.id, ownLid: sock\.user\?\.lid, attempt \}\),\s*\}\);\s*\}/);
  assert.equal(src.match(/appendSecretEditCapture\(/g).length, 1);
  assert.equal(src.match(/buildSecretEditCapture\(/g).length, 1);
  assert.equal(src.match(/SECRET_EDIT_DEBUG_FILE/g).length, 2);
});

test('each secret-edit attempt logs one debug event with no ids and no key material', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  const block = src.match(/emitDebugEvent\(\{\s*stage: 'secret_edit',[\s\S]*?\}\);/);
  assert.ok(block, 'one event per attempt');
  assert.equal(src.match(/stage: 'secret_edit'/g).length, 1);
  assert.match(block[0], /outcome: attempt\.ok \? 'decrypted' : 'unreadable',\s*reason: attempt\.ok \? '' : attempt\.reason,/);
  assert.match(block[0], /chatId: redactWhatsAppId\(chatId\),/);
  // Of the ids tried it says how many, and which FORM of each opened it.
  assert.match(block[0], /candidates: attempt\.tried\.length,/);
  assert.match(block[0], /forms: `\$\{used\.origSender\.split\('@'\)\[1\]\}\/\$\{used\.editor\.split\('@'\)\[1\]\}`/);
  for (const leak of ['original', 'messageSecret', 'secretEdit', 'encPayload', 'encIv', 'targetKey', 'sock.user']) {
    assert.equal(block[0].includes(leak), false, leak);
  }
  // `attempt.tried` holds the ids: only its length is in the event.
  assert.deepEqual(block[0].match(/attempt\.tried\S*/g), ['attempt.tried.length,']);
});

test('a secret-encrypted edit is still nothing to the pure router and to history backfill', () => {
  // Decryption needs the message store, which only the live handler has.
  // Everywhere else such a stanza reads as it always did: no text.
  const stanza = {
    key: { remoteJid: '111222333444555@lid', fromMe: false, id: 'EDIT1' },
    message: {
      messageContextInfo: {},
      secretEncryptedMessage: { targetMessageKey: { id: 'CARD1', fromMe: true }, encPayload: Buffer.alloc(40, 1), encIv: Buffer.alloc(12, 2), secretEncType: 2 },
    },
    messageTimestamp: 1,
  };
  const observed = processIncoming(stanza, { mode: 'self-chat', observeNonSelf: true });
  assert.equal(observed.payload.body, '');
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /function extractText\(msg\) \{[\s\S]{0,200}?const edit = getMessageEdit\(msg\);/);
  assert.match(src, /function buildBackfillRecord\(msg\) \{[\s\S]{0,900}?const edit = getMessageEdit\(msg\);/);
});

test('a backfilled edit carries the fields the archive files it under', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /\.\.\.\(edit \? \{ edited: true, original_message_id: edit\.targetId \} : \{\}\),/);
});

// --- a reply whose original the bridge no longer holds ---
//
// The payload, the fallback's validation and the answer's shape are unit-tested
// in bridge.native.test.mjs. The /send handler needs a socket, so what it does
// with them is pinned at source level, like the edit decisions above.

test('/send hands the caller\'s reply_fallback to the payload builder, for the first chunk only', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /replyTo,[\s\S]{0,400}?reply_fallback: replyFallback,[\s\S]{0,300}?\} = req\.body;/);
  assert.match(src, /buildTextSendPayload\(chunks\[i\], \{\s*chatId,\s*replyTo: i === 0 \? replyTo : undefined,\s*replyFallback: i === 0 \? replyFallback : undefined,\s*mentions: i === 0 \? mentions : undefined,\s*messageStore,\s*\}\);/);
  // The handler never builds a quote of its own: whether the store or the
  // fallback is used is buildTextSendPayload's decision alone.
  assert.equal(src.includes('buildReplyFallbackQuote('), false);
  // Read from the body once, handed over once (key and value): nowhere else.
  assert.equal(src.match(/\breplyFallback\b/g).length, 3);
});

test('/send answers where the quote came from, and says so in the log when there is none', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /if \(i === 0\) \{\s*quotedFrom = from;/);
  assert.match(src, /res\.json\(sendResponseBody\(\{ messageIds, replyTo, quotedFrom \}\)\);/);
  assert.match(src, /if \(fallbackRefused\) \{\s*console\.warn\(`\[bridge\] reply_fallback refused \(\$\{fallbackRefused\}\): chat=\$\{redactWhatsAppId\(chatId\)\}`\);/);
  assert.match(src, /if \(replyTo && !quotedFrom\) \{\s*console\.warn\(`\[bridge\] reply target not held, sending unquoted: chat=\$\{redactWhatsAppId\(chatId\)\}`\);/);
});

test('the message store holds 4,096 messages, and nothing else builds one', () => {
  const src = readFileSync(BRIDGE_PATH, 'utf-8');
  assert.match(src, /const MESSAGE_STORE_LIMIT = 4096;\s*const messageStore = createBoundedMessageStore\(MESSAGE_STORE_LIMIT\);/);
  assert.equal(src.match(/createBoundedMessageStore\(/g).length, 1);
});
