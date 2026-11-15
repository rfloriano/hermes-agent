import path from 'path';
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'fs';
import { createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { format } from 'util';

export const MIME_MAP = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', mov: 'video/quicktime', avi: 'video/x-msvideo',
  mkv: 'video/x-matroska', '3gp': 'video/3gpp',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function normalizeWhatsAppId(value) {
  if (!value) return '';
  // Baileys reports the bot's own ids device-qualified (`<user>:<device>@lid`), while
  // inbound mentionedJid / contextInfo.participant are not. Drop the suffix so both
  // forms compare equal; the old `':' -> '@'` swap produced `<user>@<device>@lid`,
  // which never matched and silently broke @mention / reply-to-bot gating in groups.
  return String(value).replace(/:\d+(?=@)/, '').replace(/:\d+$/, '');
}

function unwrapMessageEnvelopes(content) {
  let cur = content;
  // Envelopes nest (ephemeral wrapping viewOnce wrapping the payload); peel
  // until an inner message is reached so nested quotes resolve too.
  for (let i = 0; i < 8 && cur; i++) {
    const next =
      cur.ephemeralMessage?.message ??
      cur.viewOnceMessage?.message ??
      cur.viewOnceMessageV2?.message ??
      cur.documentWithCaptionMessage?.message ??
      // WhatsApp also wraps an edit in this envelope (the edit itself is the
      // protocolMessage inside; see getMessageEdit).
      cur.editedMessage?.message;
    if (next === undefined) break;
    cur = next;
  }
  return cur;
}

// proto.Message.ProtocolMessage.Type.MESSAGE_EDIT. A JSON dump of a message
// (history exports) carries the enum by name instead.
const MESSAGE_EDIT_TYPE = 14;

function plainTextOf(content) {
  if (!content || typeof content !== 'object') return '';
  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  if (content.imageMessage?.caption) return content.imageMessage.caption;
  if (content.videoMessage?.caption) return content.videoMessage.caption;
  if (content.documentMessage?.caption) return content.documentMessage.caption;
  return '';
}

/**
 * An edit of an earlier message (its text, or the caption of its image, video
 * or document), or null when `msg` is anything else.
 *
 * WhatsApp does not resend the message: it sends a NEW stanza whose content is
 * `protocolMessage { type: MESSAGE_EDIT, key: <the edited message>,
 * editedMessage: <the new content> }`, sometimes inside an `editedMessage`
 * envelope. Baileys upserts that stanza like any other, and since it has no
 * text or media of its own every reader here saw an empty message and dropped
 * it. A caption edit carries the new caption and no media to download.
 *
 * Returns { targetId, targetChat, text, content }: the id of the message being
 * edited, the chat the edit says that message is in (null when it names none),
 * its new text, and the edited content with its envelopes peeled.
 *
 * NOTHING HERE SAYS THE SENDER MAY EDIT THAT MESSAGE. The target id is a claim
 * made by whoever sent the stanza: see verifyMessageEdit.
 */
export function getMessageEdit(msg) {
  const protocol = unwrapMessageEnvelopes(msg?.message || {})?.protocolMessage;
  if (!protocol || !protocol.editedMessage) return null;
  if (protocol.type !== MESSAGE_EDIT_TYPE && protocol.type !== 'MESSAGE_EDIT') return null;
  const targetId = protocol.key?.id;
  if (!targetId) return null;
  const content = unwrapMessageEnvelopes(protocol.editedMessage) || {};
  return { targetId, targetChat: protocol.key?.remoteJid || null, text: plainTextOf(content), content };
}

/**
 * Whether the stanza `editMsg` may change the stored message `original`.
 *
 * An edit names its target by id, and that id is whatever the sender typed
 * into the stanza. Applied on the id alone, any member of a group could send
 * an edit naming someone else's message and rewrite what this bridge, its
 * quote cache and everything downstream believe that person said. WhatsApp's
 * own clients refuse such an edit; so does this.
 *
 * It passes only when all of these hold:
 *   - the original is known (a message this bridge stored);
 *   - the original is in THIS chat. A many-author chat's id (group, broadcast
 *     list, channel) must be equal; a DM may be the other id of the same
 *     person (phone and @lid), per `sameIdentity`;
 *   - a chat named inside the edit agrees. That key is written from the
 *     sender's side: in a group it is the group, in a DM it is the chat as the
 *     SENDER sees it, i.e. one of our own ids for an inbound edit;
 *   - the author is the same: fromMe equal on both, and the same participant
 *     (either id of that person) whenever either message names one. In a
 *     many-author chat both must name one: `@g.us`, `@broadcast` (the Status
 *     feed included) and `@newsletter` all carry many writers under one id.
 *
 * `sameIdentity(a, b)` receives two normalised ids that are not string-equal
 * and says whether they are one person; the default says no.
 *
 * Returns { ok: true } or { ok: false, reason }, reason one of
 * 'unknown_original', 'other_chat', 'names_other_chat', 'other_author'.
 * 'unknown_original' means "cannot tell" (the store is small and in memory);
 * the other three mean the edit is not its author's.
 */
export function verifyMessageEdit({ original, editMsg, edit, chatId, isGroup = false, ownIds = [], sameIdentity } = {}) {
  const same = (a, b) => {
    const x = normalizeWhatsAppId(a || '');
    const y = normalizeWhatsAppId(b || '');
    if (!x || !y) return false;
    return x === y || (typeof sameIdentity === 'function' && !!sameIdentity(x, y));
  };
  const anySame = (as, bs) => as.some(a => bs.some(b => same(a, b)));
  const exact = (a, b) => !!a && normalizeWhatsAppId(a) === normalizeWhatsAppId(b || '');

  if (!original?.key || !editMsg?.key || !edit) return { ok: false, reason: 'unknown_original' };

  // Many authors under one chat id: a group, a broadcast list (the Status feed
  // among them) and a channel. Decided from the chat id itself as well as the
  // caller's flag, so a caller that only knows "@g.us" cannot widen it.
  const manyAuthors = isGroup || isMultiAuthorChat(chatId) || isMultiAuthorChat(original.key.remoteJid);

  const originalChats = [original.key.remoteJid, original.key.remoteJidAlt];
  const inThisChat = manyAuthors ? exact(original.key.remoteJid, chatId) : anySame(originalChats, [chatId]);
  if (!inThisChat) return { ok: false, reason: 'other_chat' };

  const editFromMe = Boolean(editMsg.key.fromMe);
  if (edit.targetChat) {
    const namesThisChat = manyAuthors ? exact(edit.targetChat, chatId) : same(edit.targetChat, chatId);
    const namesUs = !manyAuthors && !editFromMe && anySame([edit.targetChat], ownIds);
    if (!namesThisChat && !namesUs) return { ok: false, reason: 'names_other_chat' };
  }

  if (Boolean(original.key.fromMe) !== editFromMe) return { ok: false, reason: 'other_author' };
  if (!editFromMe) {
    // The participant is who wrote it. It is compared whenever either side
    // carries one, whatever the chat type; in a many-author chat it is
    // required on both, so a missing one is a refusal, never a pass. Only a
    // plain DM, where neither side names a participant, has a single possible
    // author per direction.
    const wrote = [original.key.participant, original.key.participantAlt].filter(Boolean);
    const edits = [editMsg.key.participant, editMsg.key.participantAlt].filter(Boolean);
    if ((manyAuthors || wrote.length || edits.length) && !anySame(wrote, edits)) {
      return { ok: false, reason: 'other_author' };
    }
  }
  return { ok: true };
}

/** A chat id under which more than one person writes: group, broadcast list (status included), channel. */
export function isMultiAuthorChat(chatId) {
  const id = String(chatId || '');
  return id.endsWith('@g.us') || id.endsWith('@broadcast') || id.endsWith('@newsletter');
}

/**
 * Judge an incoming edit and, only when its author is verified, apply it to
 * the two places the bridge keeps a message: the store a quoted reply is built
 * from, and the quote cache. Returns verifyMessageEdit's verdict.
 *
 * The edit is not stored as a message of its own: the message it changes is
 * what gets quoted and replied to. An edit that fails the check changes
 * nothing, and no cache entry is ever created by an edit.
 *
 * An edit that could not be read (`edit.unreadable`, see getIncomingEdit) gets
 * the same verdict and is applied to nothing: there is no new text, and
 * writing its empty one would blank the message it names.
 */
export function applyIncomingEdit({ edit, editMsg, chatId, isGroup = false, ownIds = [], sameIdentity, messageStore, quotedMediaCache } = {}) {
  const original = edit ? messageStore?.get(edit.targetId) : null;
  const verdict = verifyMessageEdit({ original, editMsg, edit, chatId, isGroup, ownIds, sameIdentity });
  if (!verdict.ok || edit.unreadable) return verdict;
  messageStore.remember(applyMessageEdit(original, edit));
  const cached = quotedMediaCache?.get(chatId, edit.targetId);
  const author = { senderId: editMsg.key.participant || chatId, fromMe: editMsg.key.fromMe };
  if (cacheEntryIsBy(cached, author, sameIdentity)) {
    quotedMediaCache.remember(chatId, edit.targetId, { ...cached, body: edit.text });
  }
  return verdict;
}

/**
 * Whether a quoted-media cache entry was written from a message by this
 * author. Entries carry the sender they were cached for; one without it is
 * treated as someone else's.
 */
export function cacheEntryIsBy(entry, { senderId, fromMe }, sameIdentity) {
  if (!entry || typeof entry.fromMe !== 'boolean' || !entry.senderId) return false;
  if (entry.fromMe !== Boolean(fromMe)) return false;
  const x = normalizeWhatsAppId(entry.senderId);
  const y = normalizeWhatsAppId(senderId || '');
  if (!x || !y) return false;
  return x === y || (typeof sameIdentity === 'function' && !!sameIdentity(x, y));
}

/**
 * The stored copy of a message with an edit applied: same key, same media,
 * new text or caption. The store is what a later quoted reply is built from
 * (buildTextSendPayload), so without this a reply to an edited message quotes
 * the text it had before the edit. An edit that does not fit the stored
 * message's kind leaves it untouched.
 */
export function applyMessageEdit(original, edit) {
  if (!original?.message || !edit || edit.unreadable || typeof edit.text !== 'string') return original;
  const rewrite = (content, depth) => {
    if (!content || typeof content !== 'object' || depth > 8) return content;
    for (const envelope of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage', 'editedMessage']) {
      if (content[envelope]?.message !== undefined) {
        return { ...content, [envelope]: { ...content[envelope], message: rewrite(content[envelope].message, depth + 1) } };
      }
    }
    for (const kind of ['imageMessage', 'videoMessage', 'documentMessage']) {
      if (content[kind]) return { ...content, [kind]: { ...content[kind], caption: edit.text } };
    }
    if (content.extendedTextMessage) {
      return { ...content, extendedTextMessage: { ...content.extendedTextMessage, text: edit.text } };
    }
    if (typeof content.conversation === 'string') return { ...content, conversation: edit.text };
    return content;
  };
  return { ...original, message: rewrite(original.message, 0) };
}

// ---------------------------------------------------------------------------
// Secret-encrypted edits
// ---------------------------------------------------------------------------
//
// WhatsApp Web (and newer clients) no longer send an edit as a plain
// protocolMessage. They send `secretEncryptedMessage { targetMessageKey,
// encPayload, encIv, secretEncType: MESSAGE_EDIT }`: the same edit, encrypted
// under a key derived from the EDITED message's own secret
// (`messageContextInfo.messageSecret`, which every recipient of that message
// holds). Baileys 7.0.0-rc13 only knows the proto definition, so such an edit
// reached the upsert handler with nothing readable in it and was dropped as
// "empty". Baileys master (bb0a87e, 2026-11-13) does not decrypt it either;
// an open pull request there (#2743) does, with the derivation below.
//
// The reference is whatsmeow's msgsecret.go (DecryptSecretEncryptedMessage,
// decryptMsgSecret, generateMsgSecretKey, getOrigSenderFromKey):
//
//   key  = HKDF-SHA256(ikm = the original's 32-byte message secret, no salt,
//                      info = <original message id> <original sender>
//                             <edit sender> "Message Edit", 32 bytes)
//   text = AES-256-GCM(key, iv = encIv (12 bytes), no additional data),
//          encPayload = ciphertext followed by the 16-byte tag
//   text is a serialized Message: the protocolMessage { MESSAGE_EDIT } the
//   older form carries in the clear (sometimes in an editedMessage envelope).
//
// The two senders are ids without a device (`<user>@lid`, or
// `<user>@s.whatsapp.net`), concatenated as text with no separator. The
// construction is pinned by known-answer vectors produced by running
// whatsmeow's own generateMsgSecretKey (bridge.native.test.mjs).
//
// What no source settles is WHICH form of each sender the sending client put
// in: one person is a phone id and a @lid, and the key differs. See
// decryptSecretMessageEdit for the order tried.

// proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT. A JSON dump
// carries the enum by name. The other values (EVENT_EDIT 1, and POLL_EDIT 4 /
// POLL_ADD_OPTION 5, which this Baileys' proto does not even name) are not
// handled here.
const SECRET_ENC_TYPE_MESSAGE_EDIT = 2;
// whatsmeow: EncSecretMessageEdit.
const SECRET_EDIT_USE_CASE = 'Message Edit';
const MESSAGE_SECRET_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

/** The most (original sender, edit sender) combinations one edit is tried with. */
export const SECRET_EDIT_MAX_CANDIDATES = 8;
/** The most lines the debug capture of undecryptable edits ever holds. */
export const SECRET_EDIT_CAPTURE_LIMIT = 50;

// Bytes as Baileys delivers them (Uint8Array), or as a capture or a JSON dump
// holds them (base64 text, or a serialized Buffer). Empty counts as absent.
function toBytes(value) {
  let bytes = null;
  if (value instanceof Uint8Array) bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  else if (typeof value === 'string') bytes = Buffer.from(value, 'base64');
  else if (value && value.type === 'Buffer' && Array.isArray(value.data)) bytes = Buffer.from(value.data);
  return bytes && bytes.length ? bytes : null;
}

// whatsmeow's JID.ToNonAD().String() for a person: `<user>@<server>`, the
// device (`:7`) and agent (`.0`) dropped. '' for anything that is not a
// person's id (a group, a channel, free text), so it can never enter a key.
const PERSON_ID_RE = /^(\d+)(?:\.\d+)?(?::\d+)?@(s\.whatsapp\.net|c\.us|lid|hosted|hosted\.lid)$/;
function nonAdPersonId(value) {
  const match = PERSON_ID_RE.exec(String(value || '').trim());
  if (!match) return '';
  return `${match[1]}@${match[2] === 'c.us' ? 's.whatsapp.net' : match[2]}`;
}

function idServer(id) {
  return String(id || '').split('@')[1] || '';
}

/**
 * The ids the author of a stanza may be known by, the one the stanza itself
 * was addressed with first (whatsmeow's Info.Sender), then the other form
 * Baileys 7 carries beside it (key.participantAlt in a many-author chat,
 * key.remoteJidAlt in a direct one).
 *
 * Our own stanzas name no sender in a direct chat. whatsmeow takes the `from`
 * attribute; Baileys keeps only what that attribute was shaped like
 * (key.addressingMode), so our @lid goes first when the stanza was
 * LID-addressed, or when it does not say and the chat is a @lid, and our phone
 * id first otherwise.
 */
function authorIdForms(key, { ownId, ownLid } = {}) {
  if (!key) return [];
  const chat = String(key.remoteJid || '');
  const ownPhone = nonAdPersonId(ownId);
  const ownHidden = nonAdPersonId(ownLid);
  if (isMultiAuthorChat(chat)) {
    return uniqueStrings([
      nonAdPersonId(key.participant),
      nonAdPersonId(key.participantAlt),
      ...(key.fromMe ? [ownHidden, ownPhone] : []),
    ]);
  }
  if (key.fromMe) {
    const lidFirst = key.addressingMode ? key.addressingMode === 'lid' : chat.endsWith('@lid');
    return uniqueStrings(lidFirst ? [ownHidden, ownPhone] : [ownPhone, ownHidden]);
  }
  return uniqueStrings([
    nonAdPersonId(key.participant) || nonAdPersonId(chat),
    nonAdPersonId(key.remoteJidAlt),
    nonAdPersonId(key.participantAlt),
  ]);
}

// Where a stored message keeps its secret. whatsmeow reads the outermost
// message's messageContextInfo; the peeled content and the history-sync field
// are looked at after it, as the poll code here already does.
function messageSecretOf(original) {
  const content = original?.message || {};
  return toBytes(content.messageContextInfo?.messageSecret)
    || toBytes(unwrapMessageEnvelopes(content)?.messageContextInfo?.messageSecret)
    || toBytes(original?.messageSecret)
    || null;
}

// One derivation and one authenticated decryption. null when the tag does not
// verify (wrong ids, wrong secret, or a payload that was altered).
function openSecretEdit({ secret, targetId, origSender, editor, iv, payload }) {
  try {
    const info = Buffer.from(`${targetId}${origSender}${editor}${SECRET_EDIT_USE_CASE}`, 'utf8');
    const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), info, 32));
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(payload.subarray(payload.length - GCM_TAG_BYTES));
    return Buffer.concat([decipher.update(payload.subarray(0, payload.length - GCM_TAG_BYTES)), decipher.final()]);
  } catch {
    return null;
  }
}

// The decrypted content as an edit of `targetKey`, or why it is not one. An
// inner edit that names no message is taken to name the envelope's (the key
// it was encrypted under is bound to that id); one that names another message
// is refused, since every reader downstream goes by the inner name.
function secretEditContent(inner, targetKey) {
  const protocol = unwrapMessageEnvelopes(inner)?.protocolMessage;
  const isEdit = !!protocol?.editedMessage
    && (protocol.type === MESSAGE_EDIT_TYPE || protocol.type === 'MESSAGE_EDIT');
  if (!isEdit) return { reason: 'not_an_edit' };
  if (!protocol.key?.id) {
    return {
      content: {
        protocolMessage: { type: MESSAGE_EDIT_TYPE, key: { ...targetKey }, editedMessage: protocol.editedMessage },
      },
    };
  }
  if (protocol.key.id !== targetKey.id) return { reason: 'target_mismatch' };
  return { content: inner };
}

/**
 * The envelope of a secret-encrypted EDIT, or null when `msg` is anything
 * else, a secret-encrypted message of another kind included (an event or poll
 * edit: those are left exactly as they were).
 *
 * Returns { targetId, targetKey, secretEncType, encPayload, encIv }. One that
 * names no message cannot be an edit of anything and is null as well.
 */
export function getSecretMessageEdit(msg) {
  const envelope = unwrapMessageEnvelopes(msg?.message || {})?.secretEncryptedMessage;
  if (!envelope) return null;
  if (envelope.secretEncType !== SECRET_ENC_TYPE_MESSAGE_EDIT && envelope.secretEncType !== 'MESSAGE_EDIT') return null;
  const targetKey = envelope.targetMessageKey;
  if (!targetKey?.id || typeof targetKey.id !== 'string') return null;
  return {
    targetId: targetKey.id,
    targetKey,
    secretEncType: envelope.secretEncType,
    encPayload: envelope.encPayload,
    encIv: envelope.encIv,
  };
}

/**
 * The edit `msg` is, in either form: a readable one (getMessageEdit; a
 * secret-encrypted edit that decrypted has become one, see
 * decryptSecretMessageEdit), or a secret-encrypted edit still encrypted.
 *
 * The second kind has the same fields with nothing in them, plus
 * `unreadable: true`: { targetId, targetChat, text: '', content: {},
 * unreadable: true }. It says THAT a message was edited and which one, not
 * what it says now, and must never be applied to anything.
 */
export function getIncomingEdit(msg) {
  const readable = getMessageEdit(msg);
  if (readable) return readable;
  const secret = getSecretMessageEdit(msg);
  if (!secret) return null;
  return { targetId: secret.targetId, targetChat: secret.targetKey.remoteJid || null, text: '', content: {}, unreadable: true };
}

/**
 * Decrypt a secret-encrypted edit into the stanza it stands for.
 *
 *   msg          the stanza as Baileys upserted it (its key says who sent it)
 *   original     the message it edits, from the bridge's message store
 *   ownId/ownLid sock.user.id / sock.user.lid
 *   decodeMessage  bytes -> Message (proto.Message.decode; injected so this
 *                  module stays free of Baileys)
 *   alternateId  optional: a person's other id (phone id <-> @lid) from the
 *                session's mapping files, '' when unknown. Only called once
 *                every id the two stanzas carry has failed.
 *
 * Returns { ok: true, message, tried, used }: `message` is `msg` with the
 * decrypted content in place of the envelope, which getMessageEdit and
 * everything after it read as an ordinary edit. Or { ok: false, reason,
 * tried }, reason one of:
 *   'not_message_edit'   not a secret-encrypted edit at all
 *   'malformed'          no payload, or an IV that is not 12 bytes
 *   'unknown_original'   the edited message is not in the store
 *   'no_message_secret'  it is, and carries no secret
 *   'bad_message_secret' its secret is not 32 bytes
 *   'no_sender'          the stanza names no person as its sender
 *   'auth_failed'        no combination of ids authenticated the payload
 *   'undecodable'        it decrypted, and is not a Message
 *   'not_an_edit'        it decrypted to something that is not an edit
 *   'target_mismatch'    it decrypted to an edit of a different message
 * (the last three carry `used`, and the last two `decryptedKeys`: the field
 * names of what came out, never its content).
 *
 * `tried` lists every { origSender, editor, source } combination, in order;
 * `used` is the index of the one that authenticated.
 *
 * THE ORDER, at most SECRET_EDIT_MAX_CANDIDATES combinations, never a search:
 *
 *  1. 'whatsmeow'        whatsmeow's first try. The edit sender is the id the
 *     edit stanza was addressed with (Info.Sender). The original sender is
 *     read from the envelope's target key (getOrigSenderFromKey): that same
 *     id when the key says fromMe (it is written from the sender's side, and
 *     one edits one's own messages); otherwise the key's remoteJid in a
 *     direct chat and its participant in a many-author one.
 *  2. 'whatsmeow_stored' whatsmeow's second try: the original sender is the
 *     id the ORIGINAL arrived with (the sender its secret was stored under),
 *     when that differs.
 *  3. 'alternate'        beyond whatsmeow, which never varies the edit sender:
 *     the other form of either id as the two stanzas carry it
 *     (key.remoteJidAlt / key.participantAlt, our own two ids), both sides in
 *     the same form before mixed ones. Baileys' pull request #2743 tries
 *     these combinations too.
 *  4. 'mapped'           the same with ids from `alternateId`.
 *
 * A PASS HERE SAYS NOTHING ABOUT WHO MAY EDIT. Everyone in a chat holds the
 * secret of every message in it, and in step 1 the "original sender" is
 * simply whoever sent the edit: any member of a group can produce an edit of
 * someone else's message that decrypts. The result goes through the same
 * author check as a plain edit (verifyMessageEdit), which is what refuses it.
 */
export function decryptSecretMessageEdit({ msg, original, ownId, ownLid, decodeMessage, alternateId } = {}) {
  const tried = [];
  const fail = (reason, extra = {}) => ({ ok: false, reason, tried, ...extra });

  const envelope = getSecretMessageEdit(msg);
  if (!envelope || !msg?.key) return fail('not_message_edit');
  const payload = toBytes(envelope.encPayload);
  const iv = toBytes(envelope.encIv);
  if (!payload || payload.length < GCM_TAG_BYTES || !iv || iv.length !== GCM_IV_BYTES) return fail('malformed');
  if (!original?.key) return fail('unknown_original');
  const secret = messageSecretOf(original);
  if (!secret) return fail('no_message_secret');
  if (secret.length !== MESSAGE_SECRET_BYTES) return fail('bad_message_secret');

  const own = { ownId, ownLid };
  const editorForms = authorIdForms(msg.key, own);
  if (!editorForms.length) return fail('no_sender');

  let plaintext = null;
  const seen = new Set();
  const attempt = (origSender, editor, source) => {
    if (plaintext !== null || !origSender || !editor || tried.length >= SECRET_EDIT_MAX_CANDIDATES) return;
    const pair = `${origSender}|${editor}`;
    if (seen.has(pair)) return;
    seen.add(pair);
    tried.push({ origSender, editor, source });
    plaintext = openSecretEdit({ secret, targetId: envelope.targetId, origSender, editor, iv, payload });
  };
  // Every pairing of two short lists, both sides in the same form (@lid with
  // @lid, phone with phone) before the mixed ones.
  const sweep = (origSenders, editors, source) => {
    const pairs = [];
    for (const editor of editors) for (const origSender of origSenders) pairs.push([origSender, editor]);
    const mixed = ([origSender, editor]) => (idServer(origSender) === idServer(editor) ? 0 : 1);
    pairs.sort((a, b) => mixed(a) - mixed(b));
    for (const [origSender, editor] of pairs) attempt(origSender, editor, source);
  };

  const editor = editorForms[0];
  const target = envelope.targetKey;
  const named = target.fromMe
    ? editor
    : nonAdPersonId(isMultiAuthorChat(msg.key.remoteJid) ? target.participant : target.remoteJid);
  const storedForms = authorIdForms(original.key, own);

  attempt(named, editor, 'whatsmeow');
  attempt(storedForms[0], editor, 'whatsmeow_stored');
  const origForms = uniqueStrings([named, ...storedForms, ...(target.fromMe ? editorForms : [])]);
  sweep(origForms, editorForms, 'alternate');
  if (plaintext === null && typeof alternateId === 'function') {
    const other = (id) => {
      try { return nonAdPersonId(alternateId(id)); } catch { return ''; }
    };
    const widen = (forms) => uniqueStrings([...forms, ...forms.map(other)]);
    sweep(widen(origForms), widen(editorForms), 'mapped');
  }
  if (plaintext === null) return fail('auth_failed');

  const used = tried.length - 1;
  let inner = null;
  try {
    inner = typeof decodeMessage === 'function' ? decodeMessage(plaintext) : null;
  } catch {
    inner = null;
  }
  if (!inner || typeof inner !== 'object') return fail('undecodable', { used });
  const { content, reason } = secretEditContent(inner, target);
  if (!content) return fail(reason, { used, decryptedKeys: Object.keys(inner) });
  // As whatsmeow does: the decrypted message inherits the envelope's context
  // info when it brought none of its own.
  const outerContext = msg.message?.messageContextInfo;
  if (outerContext && !content.messageContextInfo) content.messageContextInfo = outerContext;
  return { ok: true, message: { ...msg, message: content }, tried, used };
}

/**
 * Everything needed to redo, offline, the derivation of a secret-encrypted
 * edit that did not decrypt: one line of the debug capture.
 *
 * It holds the original's message secret and the ids of both people, so it is
 * built only when the capture is on (see appendSecretEditCapture) and goes
 * nowhere but that file. No message text is in it.
 *
 * Beyond what the derivation takes today it records what would explain a
 * scheme that differs from it: the field names of each message and of its
 * context info (a card whose context info holds no `messageSecret` is the
 * whole answer), and the edit stanza's own secret.
 */
export function buildSecretEditCapture({ msg, original, ownId, ownLid, attempt, now = new Date() } = {}) {
  const envelope = unwrapMessageEnvelopes(msg?.message || {})?.secretEncryptedMessage || {};
  const base64 = (value) => {
    const bytes = toBytes(value);
    return bytes ? bytes.toString('base64') : null;
  };
  // Field names that are set (a decoded protobuf lists its empty repeated
  // fields too).
  const present = (object) => Object.keys(object || {})
    .filter(name => object[name] != null && !(Array.isArray(object[name]) && object[name].length === 0));
  const seconds = (value) => {
    if (typeof value === 'number') return value;
    if (value && typeof value.toNumber === 'function') return value.toNumber();
    return value == null ? null : Number(value) || null;
  };
  return {
    at: now.toISOString(),
    reason: attempt?.reason || null,
    key: { ...(msg?.key || {}) },
    messageTimestamp: seconds(msg?.messageTimestamp),
    messageKeys: present(msg?.message),
    contextInfoKeys: present(msg?.message?.messageContextInfo),
    messageSecret: base64(msg?.message?.messageContextInfo?.messageSecret),
    secretEncType: envelope.secretEncType ?? null,
    targetMessageKey: envelope.targetMessageKey ? { ...envelope.targetMessageKey } : null,
    encPayload: base64(envelope.encPayload),
    encIv: base64(envelope.encIv),
    original: original?.key
      ? {
          key: { ...original.key },
          messageTimestamp: seconds(original.messageTimestamp),
          messageKeys: present(original.message),
          contextInfoKeys: present(original.message?.messageContextInfo),
          messageSecret: base64(messageSecretOf(original)),
        }
      : null,
    own: { id: ownId || null, lid: ownLid || null },
    tried: attempt?.tried || [],
    ...(typeof attempt?.used === 'number' ? { used: attempt.used } : {}),
    ...(attempt?.decryptedKeys ? { decryptedKeys: attempt.decryptedKeys } : {}),
  };
}

/**
 * Append one record to the debug capture: a JSON line in a file only its
 * owner can read (0600), never more than `limit` lines in all. Does nothing
 * unless `enabled` (the bridge's debug switch): in normal operation no key
 * material is ever written anywhere. Returns whether a line was written; a
 * capture that cannot be written is not an error worth failing a message for.
 */
export function appendSecretEditCapture({ enabled, file, record, limit = SECRET_EDIT_CAPTURE_LIMIT } = {}) {
  if (!enabled || !file || !record) return false;
  try {
    let lines = 0;
    try {
      lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
    } catch (err) {
      if (err?.code !== 'ENOENT') return false;
    }
    if (lines >= limit) return false;
    const fd = openSync(file, 'a', 0o600);
    try {
      // The mode above only counts when the file is created here.
      fchmodSync(fd, 0o600);
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

export function getMessageContent(msg) {
  const raw = msg?.message || {};
  const content = unwrapMessageEnvelopes(raw);
  // A peeled envelope returns its inner message immediately: the payload
  // shape (template/buttons/list/etc.) applies to unenveloped messages.
  if (content !== raw) return content;
  if (content.templateMessage?.hydratedTemplate) return content.templateMessage.hydratedTemplate;
  if (content.buttonsMessage) return content.buttonsMessage;
  if (content.listMessage) return content.listMessage;
  return content;
}

export function getContextInfo(messageContent) {
  if (!messageContent || typeof messageContent !== 'object') return {};
  for (const value of Object.values(messageContent)) {
    if (value && typeof value === 'object' && value.contextInfo) {
      return value.contextInfo;
    }
  }
  return {};
}

export function createBoundedMessageStore(limit = 512) {
  const byId = new Map();

  function remember(msg) {
    const id = msg?.key?.id;
    if (!id) return;
    byId.delete(id);
    byId.set(id, msg);
    while (byId.size > limit) {
      const oldest = byId.keys().next().value;
      byId.delete(oldest);
    }
  }

  function get(id) {
    if (!id || !byId.has(id)) return null;
    const msg = byId.get(id);
    byId.delete(id);
    byId.set(id, msg);
    return msg;
  }

  return { remember, get };
}

/**
 * Bounded cache of the already-downloaded media (and plain text) for
 * recently seen inbound messages, keyed by "chatId:messageId".
 *
 * When a user replies to an earlier message, Baileys' contextInfo.quotedMessage
 * only carries a thumbnail-sized stub for media (or nothing at all for an
 * uncaptioned attachment) — never a way to re-fetch the full original file.
 * Without this cache, replying to a photo/video/document/voice note with no
 * caption gives the agent no text and no media reference: it looks like the
 * message never had an attachment. Since extractBridgeEvent already downloads
 * and caches the media for every inbound message as it arrives, remembering
 * that outcome here lets a later reply resolve the original file path.
 */
export function createQuotedMediaCache(limit = 512) {
  const byKey = new Map();

  function key(chatId, messageId) {
    return `${chatId || ''}:${messageId || ''}`;
  }

  function remember(chatId, messageId, payload) {
    if (!messageId) return;
    const k = key(chatId, messageId);
    byKey.delete(k);
    byKey.set(k, payload);
    while (byKey.size > limit) {
      const oldest = byKey.keys().next().value;
      byKey.delete(oldest);
    }
  }

  function get(chatId, messageId) {
    if (!messageId) return null;
    return byKey.get(key(chatId, messageId)) || null;
  }

  return { remember, get };
}

export function pollCreationMessageSecret(pollCreation) {
  return pollCreation?.message?.messageContextInfo?.messageSecret
    || pollCreation?.messageContextInfo?.messageSecret
    || null;
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    const text = String(value || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function pollUpdateForAggregation({
  pollUpdateMessage,
  pollUpdateMessageKey,
  pollCreation,
  decryptPollVote,
  getKeyAuthor,
  meId = 'me',
  pollCreatorJids = [],
  voterJids = [],
}) {
  if (!pollUpdateMessage) return null;
  const updateKey = pollUpdateMessage.pollUpdateMessageKey
    || pollUpdateMessageKey
    || pollUpdateMessage.key;
  if (!updateKey) return null;

  if (pollUpdateMessage.vote?.selectedOptions) {
    return {
      pollUpdateMessageKey: updateKey,
      vote: pollUpdateMessage.vote,
      senderTimestampMs: pollUpdateMessage.senderTimestampMs,
    };
  }

  const creationKey = pollUpdateMessage.pollCreationMessageKey;
  const secret = pollCreationMessageSecret(pollCreation);
  if (
    !creationKey?.id
    || !secret
    || !pollUpdateMessage.vote?.encPayload
    || !pollUpdateMessage.vote?.encIv
    || typeof decryptPollVote !== 'function'
    || typeof getKeyAuthor !== 'function'
  ) {
    return null;
  }

  // Baileys poll decryption keys include both creator and voter JIDs.  On
  // WhatsApp LID chats, the poll creator can be the linked-device LID even
  // when sock.user.id is the classic @s.whatsapp.net JID.  Try the exact
  // candidates the live bridge knows before falling back to the generic helper.
  const creatorCandidates = uniqueStrings([
    ...pollCreatorJids,
    getKeyAuthor(creationKey, meId),
  ]);
  const voterCandidates = uniqueStrings([
    ...voterJids,
    getKeyAuthor(updateKey, meId),
  ]);

  let lastError = null;
  for (const pollCreatorJid of creatorCandidates) {
    for (const voterJid of voterCandidates) {
      try {
        const vote = decryptPollVote(pollUpdateMessage.vote, {
          pollCreatorJid,
          pollMsgId: creationKey.id,
          pollEncKey: secret,
          voterJid,
        });
        return {
          pollUpdateMessageKey: updateKey,
          vote,
          senderTimestampMs: pollUpdateMessage.senderTimestampMs,
        };
      } catch (err) {
        lastError = err;
      }
    }
  }
  if (lastError) throw lastError;
  return null;
}

export function addMentions(payload, mentions) {
  if (payload && Array.isArray(mentions) && mentions.length > 0) {
    payload.mentions = mentions;
  }
  return payload;
}

// The most a caller-supplied quote text may hold, in characters (code points).
export const REPLY_FALLBACK_MAX_CHARS = 1024;

const PLAIN_USER_JID_RE = /^[0-9]{5,20}@(?:s\.whatsapp\.net|lid)$/;
const GROUP_JID_RE = /^[0-9-]{5,40}@g\.us$/;
const FALLBACK_MESSAGE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
// Cc (C0, DEL, C1) except the newline.
const CONTROL_EXCEPT_NEWLINE_RE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;

/**
 * The quoted message for a reply whose original this bridge no longer holds,
 * built from what the caller says the original was.
 *
 * The message store is in memory and bounded: after a restart, or once enough
 * messages have arrived in other chats, a reply to an older message used to go
 * out as plain text with nothing saying so. A caller that keeps its own record
 * of the original (the watcher's archive) can hand its text over as
 * `reply_fallback: { text, participant? }` and the reply is still a reply.
 *
 * What Baileys reads from `options.quoted` (generateWAMessageFromContent,
 * Utils/messages.js, 7.0.0-rc13) is `key.id` (the stanza id), `key.fromMe`,
 * `key.remoteJid`, `message`, and for the author of a message that is not
 * ours `participant || key.participant || key.remoteJid`. So in a direct chat
 * the chat id is the author and no participant is needed; in a group the
 * author has to be named, or the quote would be attributed to the group
 * itself. `remoteJid` is the chat being sent to, which keeps Baileys from
 * marking the quote as coming from another chat.
 *
 * The text is the caller's claim about someone else's message, so it is kept
 * to a plain bounded string and this is never used when the real message is
 * in the store (see buildTextSendPayload). Always `fromMe: false`: this quotes
 * a message received, not one sent.
 *
 * Returns { ok: true, quoted } or { ok: false, reason }.
 */
export function buildReplyFallbackQuote({ chatId, replyTo, replyFallback } = {}) {
  const refuse = (reason) => ({ ok: false, reason });
  if (!replyFallback || typeof replyFallback !== 'object' || Array.isArray(replyFallback)) return refuse('not_an_object');
  if (Object.keys(replyFallback).some((k) => k !== 'text' && k !== 'participant')) return refuse('unknown_field');
  if (typeof replyTo !== 'string' || !FALLBACK_MESSAGE_ID_RE.test(replyTo)) return refuse('message_id');
  if (typeof chatId !== 'string') return refuse('chat');
  const isGroup = GROUP_JID_RE.test(chatId);
  if (!isGroup && !PLAIN_USER_JID_RE.test(chatId)) return refuse('chat');

  if (typeof replyFallback.text !== 'string') return refuse('text');
  const text = Array.from(replyFallback.text.replace(CONTROL_EXCEPT_NEWLINE_RE, ''))
    .slice(0, REPLY_FALLBACK_MAX_CHARS)
    .join('');
  if (!text.trim()) return refuse('text');

  const key = { remoteJid: chatId, id: replyTo, fromMe: false };
  if ('participant' in replyFallback) {
    const participant = replyFallback.participant;
    if (typeof participant !== 'string' || !PLAIN_USER_JID_RE.test(participant)) return refuse('participant');
    key.participant = participant;
  } else if (isGroup) {
    return refuse('participant');
  }
  return { ok: true, quoted: { key, message: { conversation: text } } };
}

/**
 * `quotedFrom` says where the quote of a reply came from: 'store' (the real
 * message), 'fallback' (built from `replyFallback`), or false (none: the text
 * goes out plain). It is undefined when no `replyTo` was asked for.
 * `fallbackRefused` is the reason an offered fallback was needed and not used.
 */
export function buildTextSendPayload(text, { chatId, replyTo, messageStore, mentions, replyFallback } = {}) {
  const content = addMentions({ text }, mentions);
  const options = {};
  if (!replyTo) return { content, options };
  const quoted = messageStore?.get(replyTo);
  if (quoted?.key && quoted?.message) {
    // Baileys expects quoted messages as sendMessage options, not inside the
    // message content payload. Keeping this split avoids silently sending a
    // literal/ignored `quoted` field instead of a native WhatsApp reply.
    options.quoted = quoted;
    return { content, options, quotedFrom: 'store' };       // the real one always wins
  }
  if (replyFallback === undefined) return { content, options, quotedFrom: false };
  const fallback = buildReplyFallbackQuote({ chatId, replyTo, replyFallback });
  if (!fallback.ok) return { content, options, quotedFrom: false, fallbackRefused: fallback.reason };
  options.quoted = fallback.quoted;
  return { content, options, quotedFrom: 'fallback' };
}

/**
 * /send's answer. `quoted` is present only when a reply was asked for, so a
 * caller can tell a reply that went out quoting its message ('store',
 * 'fallback') from one that went out as plain text (false).
 */
export function sendResponseBody({ messageIds, replyTo, quotedFrom }) {
  return {
    success: true,
    messageId: messageIds[messageIds.length - 1],
    messageIds,
    ...(replyTo ? { quoted: quotedFrom || false } : {}),
  };
}

export function buildLocationPayload({ latitude, longitude, name, address } = {}) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new Error('latitude and longitude must be numbers');
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new Error('latitude/longitude out of range');
  }

  const location = {
    degreesLatitude: lat,
    degreesLongitude: lon,
  };
  if (name) location.name = String(name);
  if (address) location.address = String(address);
  return { location };
}

function textFromQuotedMessage(quotedMessage) {
  const content = unwrapMessageEnvelopes(quotedMessage);
  if (!content) return '';
  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  if (content.imageMessage?.caption) return content.imageMessage.caption;
  if (content.videoMessage?.caption) return content.videoMessage.caption;
  if (content.documentMessage?.caption) return content.documentMessage.caption;
  if (content.documentMessage?.fileName) return `[Document: ${content.documentMessage.fileName}]`;
  if (content.locationMessage) return formatLocationText(content.locationMessage, false);
  if (content.contactMessage) return formatContactText(content.contactMessage);
  if (content.pollCreationMessage) return formatPollText(content.pollCreationMessage);
  return '';
}

function mediaExtForMime(mime, fallback) {
  const normalized = String(mime || '').split(';', 1)[0].toLowerCase();
  const extMap = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/x-matroska': '.mkv',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    'audio/mpeg': '.mp3',
    'application/pdf': '.pdf',
  };
  return extMap[normalized] || fallback;
}

function defaultWriteMediaFile({ buffer, dir, prefix, ext, fileName }) {
  mkdirSync(dir, { recursive: true });
  let safeName = fileName ? `_${path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_')}` : '';
  if (safeName && ext && !path.extname(safeName)) {
    safeName = `${safeName}${ext}`;
  }
  const filePath = path.join(dir, `${prefix}_${randomBytes(6).toString('hex')}${safeName || ext}`);
  writeFileSync(filePath, buffer);
  return filePath;
}

function formatLocationText(location, isLive) {
  const name = location.name || location.address || '';
  const lat = location.degreesLatitude ?? location.latitude;
  const lng = location.degreesLongitude ?? location.longitude;
  const kind = isLive ? 'Live location' : 'Location';
  const coords = lat !== undefined && lng !== undefined ? `${lat},${lng}` : '';
  return `[${kind}: ${[name, coords].filter(Boolean).join(' ')}]`;
}

function locationMetadata(location, isLive) {
  return {
    name: location.name || '',
    address: location.address || '',
    latitude: location.degreesLatitude ?? location.latitude ?? null,
    longitude: location.degreesLongitude ?? location.longitude ?? null,
    isLive,
  };
}

function formatContactText(contact) {
  const name = contact.displayName || contact.vcard?.match(/FN:(.+)/)?.[1] || 'unknown';
  const phone = contact.vcard?.match(/TEL[^:]*:(.+)/)?.[1] || '';
  return `[Contact: ${[name, phone].filter(Boolean).join(' ')}]`;
}

function formatContactsText(contacts) {
  const names = contacts.map(c => c.displayName).filter(Boolean);
  return `[Contacts: ${names.join(', ') || contacts.length}]`;
}

function formatReactionText(reaction) {
  const emoji = reaction.text || '';
  const target = reaction.key?.id || '';
  return `[Reaction: ${emoji}${target ? ` to ${target}` : ''}]`;
}

function pollOptions(poll) {
  return (poll.options || [])
    .map(option => option.optionName || option.name)
    .filter(Boolean);
}

function formatPollText(poll) {
  const question = poll.name || poll.title || 'poll';
  const options = pollOptions(poll);
  return `[Poll: ${question}${options.length ? ` Options: ${options.join(', ')}` : ''}]`;
}

function formatPollUpdateText(update) {
  const target = update.pollCreationMessageKey?.id || update.key?.id || '';
  return `[Poll update${target ? `: ${target}` : ''}]`;
}

/**
 * Append a visible note for media that failed to download, so the agent knows
 * something was sent rather than silently losing the attachment. Returns
 * `content` unchanged when nothing failed. (Port of nanoclaw#2895.)
 */
export function appendMediaFailureNote(content, failures) {
  if (!failures || failures.length === 0) return content;
  const note = failures.map((t) => `[${t} could not be downloaded]`).join(' ');
  return content ? `${content}\n${note}` : note;
}

export async function extractBridgeEvent({
  msg,
  chatId,
  senderId,
  senderNumber,
  botIds = [],
  isGroup = false,
  downloadMedia,
  writeMediaFile,
  cacheDirs = {},
  lookupQuotedMedia,
}) {
  // An edit is read from the content it carries, never downloaded: a caption
  // edit names the media kind but brings no file. One still encrypted (see
  // getIncomingEdit) carries nothing readable at all.
  const edit = getIncomingEdit(msg);
  const messageContent = edit ? edit.content : getMessageContent(msg);
  const contextInfo = getContextInfo(messageContent);
  const mentionedIds = Array.from(new Set((contextInfo?.mentionedJid || []).map(normalizeWhatsAppId).filter(Boolean)));
  const quotedMessageId = contextInfo?.stanzaId || null;
  const quotedParticipant = normalizeWhatsAppId(contextInfo?.participant || '') || null;
  const quotedRemoteJid = normalizeWhatsAppId(contextInfo?.remoteJid || '') || null;
  const hasQuotedMessage = !!contextInfo?.quotedMessage;
  let quotedText = textFromQuotedMessage(contextInfo?.quotedMessage);
  let quotedMediaUrls = [];
  let quotedMediaType = '';

  // contextInfo.quotedMessage only ever carries a thumbnail-sized stub for
  // media (or nothing for an uncaptioned attachment) — never a way to
  // re-fetch the original file. Resolve the quoted message's already-cached
  // media (downloaded when it first arrived) via lookupQuotedMedia so a
  // reply to an uncaptioned photo/video/document/voice note still gives the
  // agent the original file, not just silence.
  if (quotedMessageId && typeof lookupQuotedMedia === 'function') {
    const original = lookupQuotedMedia(quotedRemoteJid || chatId, quotedMessageId);
    if (original) {
      if (original.hasMedia && original.mediaUrls?.length) {
        quotedMediaUrls = original.mediaUrls;
        quotedMediaType = original.mediaType || '';
        if (!quotedText) {
          quotedText = {
            image: 'sent an image',
            video: 'sent a video',
            gif: 'sent a GIF',
            audio: 'sent an audio message',
            ptt: 'sent a voice message',
            document: 'sent a document',
            sticker: 'sent a sticker',
          }[original.mediaType] || 'sent media';
        }
      } else if (original.body && !quotedText) {
        quotedText = original.body;
      }
    }
  }

  let body = '';
  let hasMedia = false;
  let mediaType = '';
  let mime = '';
  let fileName = '';
  let nativeType = '';
  const mediaUrls = [];
  const nativeMetadata = {};

  const mediaFailures = [];

  const saveMedia = async ({ mediaMessage, dir, prefix, fallbackExt, fileName: name, type }) => {
    if (!downloadMedia) return;
    try {
      const buf = await downloadMedia(msg);
      const ext = mediaExtForMime(mediaMessage?.mimetype, fallbackExt);
      const writer = writeMediaFile || defaultWriteMediaFile;
      const saved = await writer({ buffer: buf, dir, prefix, ext, fileName: name });
      if (saved) mediaUrls.push(saved);
    } catch (err) {
      // A failed CDN fetch (expired media URL, transient network error) must
      // never reject out of extractBridgeEvent — that would drop this message
      // AND every remaining message in the same upsert batch. Record the
      // failure so the agent is told media was sent instead of losing it
      // silently. (Port of nanoclaw#2895's never-silently-drop guarantee; the
      // reuploadRequest recovery half is already wired in bridge.js.)
      mediaFailures.push(type || 'media');
      try {
        console.warn(`[bridge] failed to download inbound ${type || 'media'}:`, err?.message || err);
      } catch {}
    }
  };

  if (edit) {
    body = edit.text;
    nativeType = edit.unreadable ? 'secretEncryptedMessage' : 'protocolMessage';
  } else if (messageContent.conversation) {
    body = messageContent.conversation;
    nativeType = 'conversation';
  } else if (messageContent.extendedTextMessage?.text) {
    body = messageContent.extendedTextMessage.text;
    nativeType = 'extendedTextMessage';
  } else if (messageContent.imageMessage) {
    const item = messageContent.imageMessage;
    body = item.caption || '';
    hasMedia = true;
    mediaType = 'image';
    nativeType = 'imageMessage';
    mime = item.mimetype || 'image/jpeg';
    await saveMedia({ mediaMessage: item, dir: cacheDirs.image, prefix: 'img', fallbackExt: '.jpg', type: 'image' });
  } else if (messageContent.videoMessage) {
    const item = messageContent.videoMessage;
    body = item.caption || '';
    hasMedia = true;
    mediaType = item.gifPlayback ? 'gif' : 'video';
    nativeType = 'videoMessage';
    mime = item.mimetype || 'video/mp4';
    nativeMetadata.video = { gifPlayback: !!item.gifPlayback };
    await saveMedia({ mediaMessage: item, dir: cacheDirs.document, prefix: 'vid', fallbackExt: '.mp4', type: mediaType });
  } else if (messageContent.audioMessage || messageContent.pttMessage) {
    const item = messageContent.pttMessage || messageContent.audioMessage;
    hasMedia = true;
    mediaType = item.ptt || messageContent.pttMessage ? 'ptt' : 'audio';
    nativeType = messageContent.pttMessage ? 'pttMessage' : 'audioMessage';
    mime = item.mimetype || 'audio/ogg';
    nativeMetadata.audio = { ptt: mediaType === 'ptt' };
    await saveMedia({ mediaMessage: item, dir: cacheDirs.audio, prefix: 'aud', fallbackExt: '.ogg', type: 'audio' });
  } else if (messageContent.documentMessage) {
    const item = messageContent.documentMessage;
    body = item.caption || '';
    hasMedia = true;
    mediaType = 'document';
    nativeType = 'documentMessage';
    mime = item.mimetype || 'application/octet-stream';
    fileName = item.fileName || 'document';
    await saveMedia({ mediaMessage: item, dir: cacheDirs.document, prefix: 'doc', fallbackExt: '.bin', fileName, type: 'document' });
  } else if (messageContent.stickerMessage) {
    hasMedia = true;
    mediaType = 'sticker';
    nativeType = 'stickerMessage';
    mime = messageContent.stickerMessage.mimetype || 'image/webp';
    body = '[Sticker]';
    nativeMetadata.sticker = {
      animated: !!messageContent.stickerMessage.isAnimated,
      mimetype: mime,
    };
    await saveMedia({ mediaMessage: messageContent.stickerMessage, dir: cacheDirs.image, prefix: 'sticker', fallbackExt: '.webp', type: 'sticker' });
  } else if (messageContent.locationMessage || messageContent.liveLocationMessage) {
    const isLive = !!messageContent.liveLocationMessage;
    const item = messageContent.liveLocationMessage || messageContent.locationMessage;
    mediaType = isLive ? 'live_location' : 'location';
    nativeType = isLive ? 'liveLocationMessage' : 'locationMessage';
    body = formatLocationText(item, isLive);
    nativeMetadata.location = locationMetadata(item, isLive);
  } else if (messageContent.contactMessage) {
    mediaType = 'contact';
    nativeType = 'contactMessage';
    body = formatContactText(messageContent.contactMessage);
    nativeMetadata.contact = {
      displayName: messageContent.contactMessage.displayName || '',
      vcard: messageContent.contactMessage.vcard || '',
    };
  } else if (messageContent.contactsArrayMessage) {
    const contacts = messageContent.contactsArrayMessage.contacts || [];
    mediaType = 'contacts';
    nativeType = 'contactsArrayMessage';
    body = formatContactsText(contacts);
    nativeMetadata.contacts = contacts.map(contact => ({
      displayName: contact.displayName || '',
      vcard: contact.vcard || '',
    }));
  } else if (messageContent.reactionMessage) {
    mediaType = 'reaction';
    nativeType = 'reactionMessage';
    body = formatReactionText(messageContent.reactionMessage);
    nativeMetadata.reaction = {
      text: messageContent.reactionMessage.text || '',
      messageId: messageContent.reactionMessage.key?.id || '',
      remoteJid: normalizeWhatsAppId(messageContent.reactionMessage.key?.remoteJid || ''),
      participant: normalizeWhatsAppId(messageContent.reactionMessage.key?.participant || ''),
    };
  } else if (messageContent.pollCreationMessage || messageContent.pollCreationMessageV2 || messageContent.pollCreationMessageV3) {
    const item = messageContent.pollCreationMessage || messageContent.pollCreationMessageV2 || messageContent.pollCreationMessageV3;
    mediaType = 'poll';
    nativeType = messageContent.pollCreationMessage ? 'pollCreationMessage' : messageContent.pollCreationMessageV2 ? 'pollCreationMessageV2' : 'pollCreationMessageV3';
    body = formatPollText(item);
    nativeMetadata.poll = {
      question: item.name || item.title || '',
      options: pollOptions(item),
      selectableCount: item.selectableOptionsCount || item.selectableCount || 1,
    };
  } else if (messageContent.pollUpdateMessage) {
    mediaType = 'poll_update';
    nativeType = 'pollUpdateMessage';
    body = formatPollUpdateText(messageContent.pollUpdateMessage);
    nativeMetadata.pollUpdate = messageContent.pollUpdateMessage;
  }

  // Surface failed downloads to the agent instead of silently losing the
  // attachment. Applied before the generic "[<type> received]" fallback so an
  // uncaptioned message whose download failed reads "[image could not be
  // downloaded]" rather than claiming the media arrived.
  body = appendMediaFailureNote(body, mediaFailures);

  if (hasMedia && !body) {
    body = `[${mediaType} received]`;
  }

  return {
    messageId: msg.key.id,
    chatId,
    senderId,
    senderName: msg.pushName || senderNumber,
    chatName: isGroup ? (chatId.split('@')[0]) : (msg.pushName || senderNumber),
    isGroup,
    body,
    hasMedia,
    mediaType,
    mime,
    fileName,
    nativeType,
    nativeMetadata,
    mediaUrls,
    mentionedIds,
    quotedMessageId,
    quotedParticipant,
    quotedRemoteJid,
    quotedText,
    quotedMediaUrls,
    quotedMediaType,
    hasQuotedMessage,
    botIds,
    readReceiptKey: {
      remoteJid: msg.key.remoteJid || chatId,
      id: msg.key.id,
      participant: msg.key.participant || senderId,
      fromMe: Boolean(msg.key.fromMe),
    },
    timestamp: msg.messageTimestamp,
    // Present only on an edit, so every other event keeps its exact shape:
    // messageId is the edit's own id, editedMessageId the message it changes.
    // editUnreadable is present only on an edit whose new content could not be
    // decrypted: its empty body means "unknown", never "the text is now empty".
    ...(edit ? { isEdit: true, editedMessageId: edit.targetId } : {}),
    ...(edit?.unreadable ? { editUnreadable: true } : {}),
  };
}

export function inferMediaType(ext) {
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) return 'image';
  if (['mp4', 'mov', 'avi', 'mkv', '3gp'].includes(ext)) return 'video';
  if (['ogg', 'opus', 'mp3', 'wav', 'm4a'].includes(ext)) return 'audio';
  return 'document';
}

export function inboundReadReceiptKeys({ key, enabled }) {
  if (!enabled || !key || key.fromMe || !key.id || !key.remoteJid) return [];
  // Preserve participant for group messages: Baileys needs the original key.
  return [key];
}

// proto.WebMessageInfo.Status values (Baileys). PENDING is our own local state, never a receipt.
const DELIVERY_STATUS_NAMES = { 0: 'error', 2: 'server_ack', 3: 'delivered', 4: 'read', 5: 'played' };
const RECEIPT_TIMESTAMP_STATUS = [
  ['playedTimestamp', 'played'], ['readTimestamp', 'read'], ['receiptTimestamp', 'delivered'],
];

/**
 * Delivery/read status of a message Hermes sent, as a queue event for the adapter to log.
 * `messages.update` carries `update.status` for 1:1 chats; `message-receipt.update` carries a
 * per-recipient `receipt` for groups. Returns null for anything that is not a status change of
 * one of our own sends (`isOwnSend(id)`), so human messages on the linked phone are never logged.
 */
export function deliveryStatusEvent({ key, update, receipt, isOwnSend }) {
  if (!key?.fromMe || !key.id || !isOwnSend(key.id)) return null;
  let status;
  let at;
  let recipientId = '';
  if (receipt) {
    const hit = RECEIPT_TIMESTAMP_STATUS.find(([field]) => receipt[field]);
    if (!hit) return null;
    [, status] = hit;
    at = Number(receipt[hit[0]]) || 0;
    recipientId = normalizeWhatsAppId(receipt.userJid || '');
  } else {
    status = DELIVERY_STATUS_NAMES[update?.status];
    if (!status) return null;
    at = Number(update.messageTimestamp) || 0;
  }
  const event = {
    event: 'delivery_status',
    messageId: key.id,
    chatId: normalizeWhatsAppId(key.remoteJid || ''),
    status,
    timestamp: at || Math.floor(Date.now() / 1000),
  };
  if (recipientId) event.recipientId = recipientId;
  const error = status === 'error' ? update?.messageStubParameters?.[0] : undefined;
  if (error) event.error = String(error);
  return event;
}

export function mediaPayloadForFile({ buffer, filePath, mediaType, caption, fileName }) {
  const ext = filePath.toLowerCase().split('.').pop();
  const type = mediaType || inferMediaType(ext);
  if (type === 'image' && ext === 'gif') {
    // Pure helper fallback: do not lie and label raw GIF bytes as mp4.
    // The live bridge tries ffmpeg conversion to WhatsApp gifPlayback video
    // before it falls back to this regular image payload.
    return { image: buffer, caption: caption || undefined, mimetype: MIME_MAP[ext] || 'image/gif' };
  }
  switch (type) {
    case 'image':
      return { image: buffer, caption: caption || undefined, mimetype: MIME_MAP[ext] || 'image/jpeg' };
    case 'video':
      return { video: buffer, caption: caption || undefined, mimetype: MIME_MAP[ext] || 'video/mp4' };
    case 'document':
      return {
        document: buffer,
        fileName: fileName || path.basename(filePath),
        caption: caption || undefined,
        mimetype: MIME_MAP[ext] || 'application/octet-stream',
      };
    default:
      return null;
  }
}

export function buildPollPayload({ question, options, selectableCount = 1 }) {
  const cleanQuestion = String(question || '').trim();
  const cleanOptions = (options || []).map(option => String(option || '').trim()).filter(Boolean);
  if (!cleanQuestion) throw new Error('question is required');
  if (cleanOptions.length < 2) throw new Error('at least two poll options are required');
  if (cleanOptions.length > 12) throw new Error('at most 12 poll options are supported');
  const count = Math.max(1, Math.min(Number(selectableCount) || 1, cleanOptions.length));
  return {
    poll: {
      name: cleanQuestion,
      values: cleanOptions,
      selectableCount: count,
      messageSecret: randomBytes(32),
    },
  };
}

export function pollCreationMessageFromPayload(payload) {
  const poll = payload?.poll;
  if (!poll) return null;
  const values = Array.isArray(poll.values) ? poll.values : [];
  const options = values.map(value => String(value || '').trim()).filter(Boolean);
  if (!poll.name || options.length < 2) return null;
  const selectableOptionsCount = Math.max(1, Math.min(Number(poll.selectableCount) || 1, options.length));
  const message = {};
  if (poll.messageSecret) {
    message.messageContextInfo = { messageSecret: poll.messageSecret };
  }
  message[selectableOptionsCount === 1 ? 'pollCreationMessageV3' : 'pollCreationMessage'] = {
    name: String(poll.name),
    options: options.map(optionName => ({ optionName })),
    selectableOptionsCount,
  };
  return message;
}

/**
 * Reconnect scheduling guard. startSocket() awaits network I/O before it
 * creates a socket or registers event handlers, so a bare
 * `setTimeout(startSocket, ...)` has two unrecoverable failure modes: a
 * rejection is unhandled (crashes the process on modern Node), and a hang
 * leaves the bridge permanently disconnected with nothing left to retry.
 * Every (re)connect must go through the scheduler this returns.
 */
export function createReconnectScheduler(startFn, {
  retryDelayMs = 5000,
  log = console.log,
  setTimeoutFn = setTimeout,
} = {}) {
  function scheduleReconnect(delayMs) {
    setTimeoutFn(() => {
      Promise.resolve()
        .then(startFn)
        .catch((err) => {
          log(`⚠️  Reconnect failed (${err?.message || err}). Retrying in ${Math.round(retryDelayMs / 1000)}s...`);
          scheduleReconnect(retryDelayMs);
        });
    }, delayMs);
  }
  return scheduleReconnect;
}

/**
 * Version resolution guard. fetchLatestBaileysVersion() is a plain fetch to
 * raw.githubusercontent.com with no AbortSignal; a stalled connection can
 * pend forever and wedge the reconnect path (the scheduler above cannot
 * retry past an await that never settles). Bound the fetch and fall back to
 * the last known-good version, or the Baileys default before first success.
 */
export function createVersionResolver(fetchVersionFn, {
  timeoutMs = 15000,
  log = console.log,
} = {}) {
  let cachedVersion = null;
  return async function resolveVersion() {
    let timer = null;
    try {
      const { version } = await Promise.race([
        fetchVersionFn(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('version fetch timed out')), timeoutMs);
        }),
      ]);
      cachedVersion = version;
    } catch (err) {
      log(`⚠️  Baileys version fetch failed (${err?.message || err}); using ${cachedVersion ? 'cached version' : 'library default'}.`);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return cachedVersion;
  };
}

const pad = (value, width = 2) => String(value).padStart(width, '0');

/** `2026-09-28 13:18:46,062` in local time: the asctime shape every file in logs/ uses. */
export function formatLogStamp(date) {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `${day} ${time},${pad(date.getMilliseconds(), 3)}`;
}

/**
 * Stamp every console.log/warn/error line. The adapter captures stdout/stderr
 * verbatim into bridge.log, which otherwise cannot be sequenced (#97021).
 */
export function installConsoleStamps(target = console) {
  for (const method of ['log', 'warn', 'error']) {
    const original = target[method].bind(target);
    target[method] = (...args) => {
      const text = format(...args);
      original('%s', text ? `${formatLogStamp(new Date())} ${text}` : text);
    };
  }
}

/** Machine-read JSON event lines bypass the console stamp so line parsers see bare JSON. */
export function writeJsonLine(payload, stream = process.stdout) {
  stream.write(`${JSON.stringify(payload)}\n`);
}
