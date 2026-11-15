/**
 * Unit tests for WhatsApp-native bridge payload helpers.
 *
 * These tests avoid importing bridge.js because that file starts an HTTP
 * server and Baileys socket at module load. Keep the helper module pure.
 */

import { strict as assert } from 'node:assert';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateWAMessage, getAggregateVotesInPollMessage, proto } from '@whiskeysockets/baileys';

import {
  addMentions,
  appendSecretEditCapture,
  applyIncomingEdit,
  applyMessageEdit,
  buildPollPayload,
  buildReplyFallbackQuote,
  buildSecretEditCapture,
  buildTextSendPayload,
  cacheEntryIsBy,
  createBoundedMessageStore,
  createQuotedMediaCache,
  decryptSecretMessageEdit,
  extractBridgeEvent,
  getIncomingEdit,
  getMessageEdit,
  getSecretMessageEdit,
  inboundReadReceiptKeys,
  isMultiAuthorChat,
  mediaPayloadForFile,
  pollCreationMessageFromPayload,
  pollUpdateForAggregation,
  REPLY_FALLBACK_MAX_CHARS,
  SECRET_EDIT_CAPTURE_LIMIT,
  SECRET_EDIT_MAX_CANDIDATES,
  sendResponseBody,
  verifyMessageEdit,
} from './bridge_helpers.js';

// -- inbound read receipts ------------------------------------------------
{
  const groupKey = {
    id: 'incoming-group-1',
    remoteJid: '120363001234567890@g.us',
    participant: '15550001111@s.whatsapp.net',
    fromMe: false,
  };

  assert.deepEqual(inboundReadReceiptKeys({ key: groupKey, enabled: false }), []);
  assert.deepEqual(
    inboundReadReceiptKeys({ key: { ...groupKey, fromMe: true }, enabled: true }),
    [],
  );
  const receiptKeys = inboundReadReceiptKeys({ key: groupKey, enabled: true });
  assert.equal(receiptKeys.length, 1);
  assert.equal(receiptKeys[0], groupKey);
  assert.equal(receiptKeys[0].participant, groupKey.participant);
  console.log('  ✓ inbound read receipts preserve the original group message key');
}

// -- quoted outbound text -------------------------------------------------
{
  const store = createBoundedMessageStore(2);
  store.remember({
    key: {
      id: 'inbound-1',
      remoteJid: '15551234567@s.whatsapp.net',
      participant: '15550001111@s.whatsapp.net',
      fromMe: false,
    },
    message: { conversation: 'original text' },
  });

  const { content, options } = buildTextSendPayload('reply text', {
    chatId: '15551234567@s.whatsapp.net',
    replyTo: 'inbound-1',
    messageStore: store,
  });

  assert.deepEqual(content, { text: 'reply text' });
  assert.equal(options.quoted.key.id, 'inbound-1');
  assert.equal(options.quoted.message.conversation, 'original text');
  console.log('  ✓ text replies include Baileys quoted message when resolvable');
}

{
  const store = createBoundedMessageStore(2);
  const { content, options } = buildTextSendPayload('plain text', {
    chatId: '15551234567@s.whatsapp.net',
    replyTo: 'missing-id',
    messageStore: store,
  });

  assert.deepEqual(content, { text: 'plain text' });
  assert.deepEqual(options, {});
  console.log('  ✓ unresolved replyTo falls back to plain text');
}

{
  const mentions = ['15550001111@s.whatsapp.net'];
  const { content } = buildTextSendPayload('hello @15550001111', { mentions });
  const media = addMentions({ image: Buffer.from('png'), caption: 'hello @15550001111' }, mentions);

  assert.deepEqual(content.mentions, mentions);
  assert.deepEqual(media.mentions, mentions);
  console.log('  ✓ outbound text and media payloads preserve native mention JIDs');
}

// -- inbound quote/media/native metadata --------------------------------
{
  const event = await extractBridgeEvent({
    msg: {
      key: {
        id: 'incoming-1',
        remoteJid: '15551234567@s.whatsapp.net',
        participant: '15550001111@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Tester',
      messageTimestamp: 123,
      message: {
        extendedTextMessage: {
          text: 'approved',
          contextInfo: {
            stanzaId: 'outbound-1',
            participant: '15559998888@s.whatsapp.net',
            remoteJid: '15551234567@s.whatsapp.net',
            quotedMessage: { conversation: 'approve deploy?' },
          },
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    botIds: ['15559998888@s.whatsapp.net'],
    downloadMedia: async () => Buffer.from(''),
  });

  assert.equal(event.quotedMessageId, 'outbound-1');
  assert.equal(event.quotedParticipant, '15559998888@s.whatsapp.net');
  assert.equal(event.quotedRemoteJid, '15551234567@s.whatsapp.net');
  assert.equal(event.quotedText, 'approve deploy?');
  assert.deepEqual(event.readReceiptKey, {
    id: 'incoming-1',
    remoteJid: '15551234567@s.whatsapp.net',
    participant: '15550001111@s.whatsapp.net',
    fromMe: false,
  });
  assert.equal(event.hasQuotedMessage, true);
  assert.equal(event.body, 'approved');
  console.log('  ✓ inbound quoted metadata includes quoted text');
}

// -- reply to uncaptioned quoted media resolves the cached original file --
{
  // contextInfo.quotedMessage only ever carries a thumbnail-sized stub for
  // media (or nothing for an uncaptioned attachment) — extractBridgeEvent
  // must fall back to lookupQuotedMedia to find the original cached file.
  const event = await extractBridgeEvent({
    msg: {
      key: {
        id: 'incoming-2',
        remoteJid: '15551234567@s.whatsapp.net',
        participant: '15550001111@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Tester',
      messageTimestamp: 123,
      message: {
        extendedTextMessage: {
          text: 'did you save this?',
          contextInfo: {
            stanzaId: 'original-image-1',
            participant: '15550001111@s.whatsapp.net',
            remoteJid: '15551234567@s.whatsapp.net',
            // Real WhatsApp traffic: an uncaptioned quoted image carries no
            // usable text, just a thumbnail-only imageMessage stub.
            quotedMessage: { imageMessage: {} },
          },
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    botIds: [],
    downloadMedia: async () => Buffer.from(''),
    lookupQuotedMedia: (chatId, messageId) => {
      assert.equal(chatId, '15551234567@s.whatsapp.net');
      assert.equal(messageId, 'original-image-1');
      return { hasMedia: true, mediaType: 'image', mediaUrls: ['/cache/image/img_original.jpg'] };
    },
  });

  assert.deepEqual(event.quotedMediaUrls, ['/cache/image/img_original.jpg']);
  assert.equal(event.quotedMediaType, 'image');
  assert.equal(event.quotedText, 'sent an image');
  console.log('  ✓ reply to uncaptioned quoted image resolves cached original file');
}

// -- bare quote-reply (no own text/media) still resolves quoted media -----
{
  // A reply with no caption of its own (e.g. a bare quote of an uncaptioned
  // image) has empty own body/media, so bridge.js's empty-message guard must
  // consult quotedMediaUrls rather than only event.body/event.hasMedia, or
  // the reply is dropped even though extractBridgeEvent resolved real content.
  const event = await extractBridgeEvent({
    msg: {
      key: {
        id: 'incoming-4',
        remoteJid: '15551234567@s.whatsapp.net',
        participant: '15550001111@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Tester',
      messageTimestamp: 123,
      message: {
        extendedTextMessage: {
          text: '',
          contextInfo: {
            stanzaId: 'original-image-2',
            participant: '15550001111@s.whatsapp.net',
            remoteJid: '15551234567@s.whatsapp.net',
            quotedMessage: { imageMessage: {} },
          },
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    botIds: [],
    downloadMedia: async () => Buffer.from(''),
    lookupQuotedMedia: () => ({ hasMedia: true, mediaType: 'image', mediaUrls: ['/cache/image/img_original.jpg'] }),
  });

  assert.equal(event.body, '');
  assert.equal(event.hasMedia, false);
  assert.deepEqual(event.quotedMediaUrls, ['/cache/image/img_original.jpg']);
  console.log('  ✓ bare quote-reply with no own content still carries resolved quoted media');
}

// -- quoted media lookup miss leaves quoted fields empty (no crash) -------
{
  const event = await extractBridgeEvent({
    msg: {
      key: {
        id: 'incoming-3',
        remoteJid: '15551234567@s.whatsapp.net',
        participant: '15550001111@s.whatsapp.net',
        fromMe: false,
      },
      messageTimestamp: 123,
      message: {
        extendedTextMessage: {
          text: 'thanks',
          contextInfo: {
            stanzaId: 'long-gone-message',
            participant: '15550001111@s.whatsapp.net',
            remoteJid: '15551234567@s.whatsapp.net',
            quotedMessage: { imageMessage: {} },
          },
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    botIds: [],
    downloadMedia: async () => Buffer.from(''),
    lookupQuotedMedia: () => null,
  });

  assert.deepEqual(event.quotedMediaUrls, []);
  assert.equal(event.quotedMediaType, '');
  console.log('  ✓ quoted media cache miss leaves quoted media fields empty');
}

{
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'doc-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: {
        documentMessage: {
          caption: 'see attached',
          fileName: 'report.pdf',
          mimetype: 'application/pdf',
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    downloadMedia: async () => Buffer.from('pdf'),
    writeMediaFile: async () => '/tmp/report.pdf',
  });

  assert.equal(event.hasMedia, true);
  assert.equal(event.mediaType, 'document');
  assert.equal(event.mime, 'application/pdf');
  assert.equal(event.fileName, 'report.pdf');
  assert.equal(event.nativeType, 'documentMessage');
  assert.deepEqual(event.mediaUrls, ['/tmp/report.pdf']);
  console.log('  ✓ inbound document metadata preserves MIME and filename');
}

{
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'hermes-wa-doc-'));
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'doc-2', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: {
        documentMessage: {
          caption: 'see attached',
          fileName: 'report',
          mimetype: 'application/pdf',
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    downloadMedia: async () => Buffer.from('pdf'),
    cacheDirs: { document: cacheDir },
  });

  assert.equal(event.mediaUrls.length, 1);
  assert.ok(event.mediaUrls[0].endsWith('_report.pdf'), event.mediaUrls[0]);
  console.log('  ✓ MIME extension is preserved when document filename has none');
}

{
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'loc-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: {
        locationMessage: {
          name: 'HQ',
          degreesLatitude: 41.015,
          degreesLongitude: 28.979,
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
  });

  assert.equal(event.mediaType, 'location');
  assert.equal(event.body, '[Location: HQ 41.015,28.979]');
  assert.deepEqual(event.nativeMetadata.location, {
    name: 'HQ',
    address: '',
    latitude: 41.015,
    longitude: 28.979,
    isLive: false,
  });
  console.log('  ✓ native location messages get text fallback and metadata');
}

{
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'poll-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: {
        pollCreationMessage: {
          name: 'Approve deploy?',
          options: [{ optionName: 'Approve' }, { optionName: 'Deny' }],
          selectableOptionsCount: 1,
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
  });

  assert.equal(event.mediaType, 'poll');
  assert.equal(event.body, '[Poll: Approve deploy? Options: Approve, Deny]');
  assert.deepEqual(event.nativeMetadata.poll.options, ['Approve', 'Deny']);
  console.log('  ✓ poll creation messages get text fallback and metadata');
}

// -- outbound media/poll helpers -----------------------------------------
{
  const payload = mediaPayloadForFile({
    buffer: Buffer.from('gif89a'),
    filePath: '/tmp/loop.gif',
    mediaType: 'image',
    caption: 'loop',
  });

  assert.ok(payload.image, 'pure helper fallback keeps raw GIF as image bytes');
  assert.equal(payload.gifPlayback, undefined);
  assert.equal(payload.mimetype, 'image/gif');
  assert.equal(payload.caption, 'loop');
  console.log('  ✓ local GIF helper fallback stays truthful; live bridge converts to gifPlayback when possible');
}

{
  const payload = buildPollPayload({
    question: 'Proceed?',
    options: ['Approve', 'Deny'],
    selectableCount: 1,
  });

  assert.equal(payload.poll.name, 'Proceed?');
  assert.deepEqual(payload.poll.values, ['Approve', 'Deny']);
  assert.equal(payload.poll.selectableCount, 1);
  assert.equal(Buffer.isBuffer(payload.poll.messageSecret), true);
  assert.equal(payload.poll.messageSecret.length, 32);
  assert.deepEqual(pollCreationMessageFromPayload(payload), {
    messageContextInfo: {
      messageSecret: payload.poll.messageSecret,
    },
    pollCreationMessageV3: {
      name: 'Proceed?',
      options: [{ optionName: 'Approve' }, { optionName: 'Deny' }],
      selectableOptionsCount: 1,
    },
  });
  console.log('  ✓ poll payload primitive carries a cacheable vote secret');
}

{
  const pollCreation = {
    key: {
      id: 'poll-creation',
      remoteJid: '15551234567@s.whatsapp.net',
      fromMe: true,
    },
    message: {
      messageContextInfo: {
        messageSecret: Buffer.from('0123456789abcdef0123456789abcdef'),
      },
      pollCreationMessageV3: {
        name: 'Proceed?',
        options: [{ optionName: 'Approve' }, { optionName: 'Deny' }],
        selectableOptionsCount: 1,
      },
    },
  };
  const voteKey = {
    id: 'vote-message',
    remoteJid: '15551234567@s.whatsapp.net',
    participant: '15550001111@s.whatsapp.net',
    fromMe: false,
  };
  const encryptedVote = {
    encPayload: Buffer.from('payload'),
    encIv: Buffer.from('iv'),
  };

  const attempts = [];
  const pollUpdate = pollUpdateForAggregation({
    pollUpdateMessage: {
      pollCreationMessageKey: pollCreation.key,
      vote: encryptedVote,
      senderTimestampMs: 123,
    },
    pollUpdateMessageKey: voteKey,
    pollCreation,
    decryptPollVote: (vote, ctx) => {
      attempts.push({ pollCreatorJid: ctx.pollCreatorJid, voterJid: ctx.voterJid });
      assert.equal(vote, encryptedVote);
      assert.equal(ctx.pollMsgId, 'poll-creation');
      assert.equal(ctx.pollEncKey, pollCreation.message.messageContextInfo.messageSecret);
      if (ctx.pollCreatorJid !== 'creator-lid@lid') {
        throw new Error('wrong creator jid');
      }
      assert.equal(ctx.voterJid, '15550001111@s.whatsapp.net');
      return {
        selectedOptions: [createHash('sha256').update(Buffer.from('Approve')).digest()],
      };
    },
    getKeyAuthor: (key, meId = 'me') => (key?.fromMe ? meId : key?.participant || key?.remoteJid || ''),
    meId: 'classic-me@s.whatsapp.net',
    pollCreatorJids: ['classic-me@s.whatsapp.net', 'creator-lid@lid'],
  });

  assert.deepEqual(attempts.map(item => item.pollCreatorJid), ['classic-me@s.whatsapp.net', 'creator-lid@lid']);

  assert.equal(pollUpdate.pollUpdateMessageKey.id, 'vote-message');
  assert.equal(pollUpdate.senderTimestampMs, 123);
  const aggregation = getAggregateVotesInPollMessage({
    message: pollCreation.message,
    pollUpdates: [pollUpdate],
  });
  assert.deepEqual(
    aggregation.map(option => ({ name: option.name, voters: option.voters })),
    [
      { name: 'Approve', voters: ['15550001111@s.whatsapp.net'] },
      { name: 'Deny', voters: [] },
    ],
  );
  console.log('  ✓ encrypted poll upserts are wrapped into Baileys aggregation shape');
}

// -- media download failure containment (port of nanoclaw#2895) -----------
{
  // A throwing downloadMedia (expired CDN URL) must not reject out of
  // extractBridgeEvent — before this guard the whole upsert batch died and
  // the message was silently dropped.
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'img-fail-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: { imageMessage: { caption: '', mimetype: 'image/jpeg' } },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15551234567@s.whatsapp.net',
    senderNumber: '15551234567',
    downloadMedia: async () => { throw new Error('Failed to fetch stream from https://mmg.whatsapp.net/x'); },
    cacheDirs: { image: mkdtempSync(path.join(tmpdir(), 'wa-media-')) },
  });
  assert.equal(event.hasMedia, true);
  assert.equal(event.mediaUrls.length, 0);
  assert.equal(event.body, '[image could not be downloaded]');
  console.log('  ✓ failed media download is contained and surfaced in body');
}

{
  // Captioned message keeps the caption and appends the failure note.
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'doc-fail-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: { documentMessage: { caption: 'see attached', fileName: 'q.pdf', mimetype: 'application/pdf' } },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15551234567@s.whatsapp.net',
    senderNumber: '15551234567',
    downloadMedia: async () => { throw new Error('boom'); },
    cacheDirs: { document: mkdtempSync(path.join(tmpdir(), 'wa-media-')) },
  });
  assert.equal(event.body, 'see attached\n[document could not be downloaded]');
  assert.equal(event.mediaUrls.length, 0);
  console.log('  ✓ captioned failed download keeps caption and appends note');
}

// -- quoted message envelopes --------------------------------------------
{
  // WhatsApp wraps disappearing (ephemeral), view-once and re-shared
  // document messages in envelope types. The quote extractor must see
  // through them, or a reply to such a message keeps its quoted ID but
  // loses the quoted text entirely (#106066).
  for (const [fixture, quotedMessage] of [
    ['plain conversation', { conversation: 'Example appointment at 11:40' }],
    ['ephemeral-wrapped', {
      ephemeralMessage: { message: { conversation: 'Example appointment at 11:40' } },
    }],
    ['view-once wrapped', {
      viewOnceMessageV2: { message: { conversation: 'Example appointment at 11:40' } },
    }],
    ['document-with-caption envelope', {
      documentWithCaptionMessage: {
        message: { documentMessage: { caption: 'the signed contract', fileName: 'contract.pdf' } },
      },
    }],
    ['extended text inside ephemeral', {
      ephemeralMessage: {
        message: { extendedTextMessage: { text: 'Example appointment at 11:40' } },
      },
    }],
  ]) {
    const event = await extractBridgeEvent({
      msg: {
        key: { id: `reply-${fixture}`, remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
        messageTimestamp: 123,
        message: {
          extendedTextMessage: {
            text: 'confirmed',
            contextInfo: {
              stanzaId: 'original-id',
              participant: '15559998888@s.whatsapp.net',
              quotedMessage,
            },
          },
        },
      },
      chatId: '15551234567@s.whatsapp.net',
      senderId: '15550001111@s.whatsapp.net',
      senderNumber: '15550001111',
      botIds: ['15559998888@s.whatsapp.net'],
      downloadMedia: async () => Buffer.from(''),
    });
    assert.equal(event.quotedMessageId, 'original-id', fixture);
    assert.equal(event.hasQuotedMessage, true, fixture);
    if (fixture === 'document-with-caption envelope') {
      assert.equal(event.quotedText, 'the signed contract', fixture);
    } else {
      assert.equal(event.quotedText, 'Example appointment at 11:40', fixture);
    }
  }
  console.log('  ✓ quoted message text survives ephemeral/view-once/document envelopes');
}

{
  // Nested envelopes (ephemeral wrapping viewOnce wrapping the payload) and
  // the second envelope position: quoted text must resolve there as well.
  const quotedMessage = {
    ephemeralMessage: {
      message: {
        viewOnceMessageV2: {
          message: { extendedTextMessage: { text: 'Example appointment at 11:40' } },
        },
      },
    },
  };
  const event = await extractBridgeEvent({
    msg: {
      key: { id: 'reply-nested', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
      messageTimestamp: 123,
      message: {
        ephemeralMessage: {
          message: {
            extendedTextMessage: {
              text: 'confirmed',
              contextInfo: { stanzaId: 'original-id', participant: '15559998888@s.whatsapp.net', quotedMessage },
            },
          },
        },
      },
    },
    chatId: '15551234567@s.whatsapp.net',
    senderId: '15550001111@s.whatsapp.net',
    senderNumber: '15550001111',
    botIds: ['15559998888@s.whatsapp.net'],
    downloadMedia: async () => Buffer.from(''),
  });
  assert.equal(event.quotedMessageId, 'original-id');
  assert.equal(event.hasQuotedMessage, true);
  assert.equal(event.quotedText, 'Example appointment at 11:40');
  console.log('  ✓ nested envelopes: quote text resolves through both layers');
}

// -- edited messages ------------------------------------------------------
//
// The shape is what Baileys upserts for an edit: a new stanza whose content is
// protocolMessage { type: 14, key: <the edited message>, editedMessage }. The
// captions are the layout a guide service uses for a booking card, where the
// time only ever arrives as an edit of the image's caption.
{
  const chatId = '15551234567@s.whatsapp.net';
  const caption = '*The Barnstormer*\nMapa: *54*\nHorário: *3:10 às 4:10 hrs*';
  const captionEdit = {
    key: { id: 'edit-stanza-1', remoteJid: chatId, fromMe: false },
    messageTimestamp: 1771350000,
    pushName: 'Guide',
    message: {
      protocolMessage: {
        key: { id: 'card-1', remoteJid: chatId, fromMe: false },
        type: 14,
        editedMessage: { imageMessage: { caption, mimetype: 'image/jpeg' } },
        timestampMs: 1771350000000,
      },
    },
  };

  assert.deepEqual(getMessageEdit(captionEdit), {
    targetId: 'card-1',
    targetChat: chatId,
    text: caption,
    content: { imageMessage: { caption, mimetype: 'image/jpeg' } },
  });

  let downloads = 0;
  const event = await extractBridgeEvent({
    msg: captionEdit,
    chatId,
    senderId: chatId,
    senderNumber: '15551234567',
    downloadMedia: async () => { downloads += 1; return Buffer.from('x'); },
  });
  assert.equal(event.isEdit, true);
  assert.equal(event.editedMessageId, 'card-1');
  assert.equal(event.messageId, 'edit-stanza-1', 'the event keeps its own id; the target travels beside it');
  assert.equal(event.body, caption);
  assert.equal(event.hasMedia, false, 'a caption edit brings no file');
  assert.equal(event.mediaType, '');
  assert.deepEqual(event.mediaUrls, []);
  assert.equal(downloads, 0, 'and nothing is downloaded for it');
  assert.equal(event.timestamp, 1771350000);
  console.log('  ✓ an edited image caption is an event with the new text and the id it edits');
}

{
  const chatId = '15551234567@s.whatsapp.net';
  // The same edit inside the editedMessage envelope, the enum by name (a JSON
  // dump of history), and a plain text edit.
  const wrapped = {
    key: { id: 'edit-stanza-2', remoteJid: chatId, fromMe: false },
    message: {
      editedMessage: {
        message: {
          protocolMessage: {
            key: { id: 'text-1' },
            type: 'MESSAGE_EDIT',
            editedMessage: { extendedTextMessage: { text: 'às 15h, não 14h' } },
          },
        },
      },
    },
  };
  assert.deepEqual(getMessageEdit(wrapped), {
    targetId: 'text-1',
    targetChat: null,
    text: 'às 15h, não 14h',
    content: { extendedTextMessage: { text: 'às 15h, não 14h' } },
  });
  const event = await extractBridgeEvent({ msg: wrapped, chatId, senderId: chatId, senderNumber: '15551234567' });
  assert.equal(event.isEdit, true);
  assert.equal(event.editedMessageId, 'text-1');
  assert.equal(event.body, 'às 15h, não 14h');
  console.log('  ✓ an enveloped edit and an edit named by its enum resolve the same way');
}

{
  const chatId = '15551234567@s.whatsapp.net';
  // Everything that is NOT an edit keeps its exact shape: no isEdit key at all.
  const plain = await extractBridgeEvent({
    msg: { key: { id: 'plain-1', remoteJid: chatId, fromMe: false }, message: { conversation: 'oi' } },
    chatId,
    senderId: chatId,
    senderNumber: '15551234567',
  });
  assert.equal('isEdit' in plain, false);
  assert.equal('editedMessageId' in plain, false);

  for (const notAnEdit of [
    { message: { conversation: 'oi' } },
    { message: { protocolMessage: { type: 0, key: { id: 'revoked-1' } } } },                      // a delete
    { message: { protocolMessage: { type: 14, editedMessage: { conversation: 'x' } } } },          // no target
    { message: { protocolMessage: { type: 14, key: { id: 'x' } } } },                              // no content
    { message: null },
    {},
    null,
  ]) {
    assert.equal(getMessageEdit(notAnEdit), null);
  }
  console.log('  ✓ only a MESSAGE_EDIT with a target and a content counts as an edit');
}

{
  // The stored copy of the edited message takes the new text, so a later
  // quoted reply to it quotes what it says now, with the media it always had.
  const image = {
    key: { id: 'card-1', remoteJid: '15551234567@s.whatsapp.net', fromMe: false },
    message: { imageMessage: { caption: 'Horário: *9:00 às 10:00 hrs*', mimetype: 'image/jpeg', url: 'https://cdn.example/x' } },
  };
  const edited = applyMessageEdit(image, { targetId: 'card-1', text: 'Horário: *3:10 às 4:10 hrs*' });
  assert.equal(edited.key, image.key);
  assert.equal(edited.message.imageMessage.caption, 'Horário: *3:10 às 4:10 hrs*');
  assert.equal(edited.message.imageMessage.url, 'https://cdn.example/x');
  assert.equal(image.message.imageMessage.caption, 'Horário: *9:00 às 10:00 hrs*', 'the original object is not mutated');

  const ephemeralText = { key: { id: 't' }, message: { ephemeralMessage: { message: { extendedTextMessage: { text: 'old', contextInfo: { stanzaId: 'q' } } } } } };
  const editedText = applyMessageEdit(ephemeralText, { text: 'new' });
  assert.equal(editedText.message.ephemeralMessage.message.extendedTextMessage.text, 'new');
  assert.equal(editedText.message.ephemeralMessage.message.extendedTextMessage.contextInfo.stanzaId, 'q');

  assert.equal(applyMessageEdit({ key: { id: 'c' }, message: { conversation: 'old' } }, { text: 'new' }).message.conversation, 'new');
  const sticker = { key: { id: 's' }, message: { stickerMessage: { mimetype: 'image/webp' } } };
  assert.deepEqual(applyMessageEdit(sticker, { text: 'new' }), sticker);
  assert.equal(applyMessageEdit(null, { text: 'new' }), null);

  const store = createBoundedMessageStore(4);
  store.remember(image);
  store.remember(applyMessageEdit(store.get('card-1'), { text: 'Horário: *3:10 às 4:10 hrs*' }));
  const { options } = buildTextSendPayload('Entramos', { replyTo: 'card-1', messageStore: store });
  assert.equal(options.quoted.key.id, 'card-1');
  assert.equal(options.quoted.message.imageMessage.caption, 'Horário: *3:10 às 4:10 hrs*');
  console.log('  ✓ a reply to an edited message quotes its edited text');
}

// -- who may edit a message -----------------------------------------------
//
// The id an edit names is a claim by whoever sent it. These are the cases the
// upsert handler decides on: only the author, in the chat the message was sent
// in, changes it.
{
  const group = '120363001234567890@g.us';
  const alice = '15550001111@s.whatsapp.net';
  const mallory = '15550002222@s.whatsapp.net';
  const aliceLid = '99990001111@lid';
  const me = ['5521900000000@s.whatsapp.net', '77770000000@lid'];
  // One person, two ids: the bridge resolves this through its mapping files.
  const sameIdentity = (a, b) => [a, b].sort().join() === [alice, aliceLid].sort().join();

  const groupOriginal = { key: { id: 'm1', remoteJid: group, participant: alice, fromMe: false }, message: { conversation: 'chego às 10h' } };
  const editBy = (participant, { remoteJid = group, targetChat = group, fromMe = false } = {}) => {
    const msg = {
      key: { id: 'e1', remoteJid, participant, fromMe },
      message: { protocolMessage: { type: 14, key: { id: 'm1', ...(targetChat ? { remoteJid: targetChat } : {}) }, editedMessage: { conversation: 'chego às 23h' } } },
    };
    return { editMsg: msg, edit: getMessageEdit(msg) };
  };
  const check = (original, e, extra = {}) => verifyMessageEdit({ original, ...e, chatId: e.editMsg.key.remoteJid, isGroup: e.editMsg.key.remoteJid.endsWith('@g.us'), ownIds: me, sameIdentity, ...extra });

  // The author edits her own message: text...
  assert.deepEqual(check(groupOriginal, editBy(alice)), { ok: true });
  // ...under her other id too.
  assert.deepEqual(check(groupOriginal, editBy(aliceLid)), { ok: true });
  assert.deepEqual(check({ ...groupOriginal, key: { ...groupOriginal.key, participant: aliceLid, participantAlt: alice } }, editBy(alice), { sameIdentity: undefined }), { ok: true });

  // Another member of the group names Alice's message: refused.
  assert.deepEqual(check(groupOriginal, editBy(mallory)), { ok: false, reason: 'other_author' });
  // Without an identity resolver, a different id is a different person.
  assert.deepEqual(check(groupOriginal, editBy(aliceLid), { sameIdentity: undefined }), { ok: false, reason: 'other_author' });
  // A group edit with no participant at all is nobody's.
  assert.deepEqual(check(groupOriginal, editBy(undefined)), { ok: false, reason: 'other_author' });
  // The owner cannot "edit" a contact's message, nor a contact the owner's.
  assert.deepEqual(check(groupOriginal, editBy(undefined, { fromMe: true })), { ok: false, reason: 'other_author' });
  assert.deepEqual(check({ key: { id: 'm1', remoteJid: group, fromMe: true }, message: { conversation: 'x' } }, editBy(alice)), { ok: false, reason: 'other_author' });

  // The same id, known from ANOTHER chat: an edit sent in this one does not reach it.
  const elsewhere = '120363009999999999@g.us';
  assert.deepEqual(check(groupOriginal, editBy(alice, { remoteJid: elsewhere, targetChat: elsewhere })), { ok: false, reason: 'other_chat' });
  // Sent here, by the author, but naming another chat as the target's.
  assert.deepEqual(check(groupOriginal, editBy(alice, { targetChat: elsewhere })), { ok: false, reason: 'names_other_chat' });
  // An edit that names no chat is judged on the stored message alone.
  assert.deepEqual(check(groupOriginal, editBy(alice, { targetChat: null })), { ok: true });

  // A message this bridge does not hold cannot be judged.
  assert.deepEqual(check(null, editBy(alice)), { ok: false, reason: 'unknown_original' });
  assert.deepEqual(check(undefined, editBy(alice)), { ok: false, reason: 'unknown_original' });
  console.log('  ✓ in a group only the author of a message, in that group, may edit it');
}

{
  const guide = '5511999990000@s.whatsapp.net';
  const guideLid = '147000000000000@lid';
  const stranger = '5511888880000@s.whatsapp.net';
  const me = ['5521900000000@s.whatsapp.net', '77770000000@lid'];
  const sameIdentity = (a, b) => [a, b].sort().join() === [guide, guideLid].sort().join();
  const card = { key: { id: 'card-1', remoteJid: guide, fromMe: false }, message: { imageMessage: { caption: 'Horário: *9:00 às 10:00 hrs*' } } };
  const captionEdit = ({ chat = guide, targetChat, fromMe = false } = {}) => {
    const msg = {
      key: { id: 'e2', remoteJid: chat, fromMe },
      message: { protocolMessage: { type: 14, key: { id: 'card-1', ...(targetChat ? { remoteJid: targetChat } : {}) }, editedMessage: { imageMessage: { caption: 'Horário: *3:10 às 4:10 hrs*' } } } },
    };
    return { editMsg: msg, edit: getMessageEdit(msg), chatId: chat, isGroup: false, ownIds: me, sameIdentity };
  };

  // The contact edits the caption of her own image. The key inside an edit is
  // written from the SENDER's side, so in a DM it names us, in either id.
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ targetChat: me[0] }) }), { ok: true });
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ targetChat: me[1] }) }), { ok: true });
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ targetChat: guide }) }), { ok: true });
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit() }), { ok: true });
  // The same contact, arriving under her other id.
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ chat: guideLid }) }), { ok: true });

  // A different contact's DM carrying the card's id: another chat.
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ chat: stranger }) }), { ok: false, reason: 'other_chat' });
  // An edit that names a third party's chat.
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ targetChat: stranger }) }), { ok: false, reason: 'names_other_chat' });
  // Our own edit (from the phone) of HER message.
  assert.deepEqual(verifyMessageEdit({ original: card, ...captionEdit({ fromMe: true }) }), { ok: false, reason: 'other_author' });
  // Our own edit of our own message names the chat as we see it.
  const mine = { key: { id: 'card-1', remoteJid: guide, fromMe: true }, message: { conversation: 'x' } };
  assert.deepEqual(verifyMessageEdit({ original: mine, ...captionEdit({ fromMe: true, targetChat: guide }) }), { ok: true });
  assert.deepEqual(verifyMessageEdit({ original: mine, ...captionEdit({ fromMe: true, targetChat: me[0] }) }), { ok: false, reason: 'names_other_chat' });
  console.log('  ✓ in a DM the contact edits her own messages, and nobody else\'s');
}

{
  // A group is not the only chat with many writers under one id. The Status
  // feed, a broadcast list and a channel are too, and none of them ends in
  // @g.us: the participant decides there as well, flag or no flag.
  const alice = '15550001111@s.whatsapp.net';
  const mallory = '15550002222@s.whatsapp.net';
  const aliceLid = '99990001111@lid';
  const sameIdentity = (a, b) => [a, b].sort().join() === [alice, aliceLid].sort().join();
  assert.equal(isMultiAuthorChat('120363001234567890@g.us'), true);
  assert.equal(isMultiAuthorChat('status@broadcast'), true);
  assert.equal(isMultiAuthorChat('1700000000@broadcast'), true);
  assert.equal(isMultiAuthorChat('120363000000000001@newsletter'), true);
  assert.equal(isMultiAuthorChat(alice), false);
  assert.equal(isMultiAuthorChat(aliceLid), false);
  assert.equal(isMultiAuthorChat(''), false);

  for (const chat of ['status@broadcast', '1700000000@broadcast', '120363000000000001@newsletter']) {
    const original = { key: { id: 'p1', remoteJid: chat, participant: alice, fromMe: false }, message: { conversation: 'promoção até sexta' } };
    const attempt = (participant, extra = {}) => {
      const editMsg = {
        key: { id: 'e1', remoteJid: chat, fromMe: false, ...(participant ? { participant } : {}) },
        message: { protocolMessage: { type: 14, key: { id: 'p1', remoteJid: chat }, editedMessage: { conversation: 'promoção acabou' } } },
      };
      // isGroup false, as the upsert handler computes it for these chats.
      return verifyMessageEdit({ original, editMsg, edit: getMessageEdit(editMsg), chatId: chat, isGroup: false, ownIds: [], sameIdentity, ...extra });
    };
    assert.deepEqual(attempt(alice), { ok: true }, chat);
    assert.deepEqual(attempt(aliceLid), { ok: true }, chat);
    // Another author of the same feed names Alice's post.
    assert.deepEqual(attempt(mallory), { ok: false, reason: 'other_author' }, chat);
    // No participant on the edit: a refusal there, not a pass.
    assert.deepEqual(attempt(undefined), { ok: false, reason: 'other_author' }, chat);
    // No participant on the ORIGINAL either side: still a refusal.
    const bare = { key: { id: 'p1', remoteJid: chat, fromMe: false }, message: { conversation: 'x' } };
    const editMsg = { key: { id: 'e1', remoteJid: chat, fromMe: false }, message: { protocolMessage: { type: 14, key: { id: 'p1' }, editedMessage: { conversation: 'y' } } } };
    assert.deepEqual(verifyMessageEdit({ original: bare, editMsg, edit: getMessageEdit(editMsg), chatId: chat, isGroup: false }),
      { ok: false, reason: 'other_author' }, chat);
    // And the stores do not move.
    const messageStore = createBoundedMessageStore(4);
    const quotedMediaCache = createQuotedMediaCache(4);
    messageStore.remember(original);
    quotedMediaCache.remember(chat, 'p1', { body: 'promoção até sexta', hasMedia: false, mediaType: '', mediaUrls: [], senderId: alice, fromMe: false });
    const forged = { key: { id: 'e9', remoteJid: chat, participant: mallory, fromMe: false }, message: { protocolMessage: { type: 14, key: { id: 'p1' }, editedMessage: { conversation: 'promoção acabou' } } } };
    assert.equal(applyIncomingEdit({ edit: getMessageEdit(forged), editMsg: forged, chatId: chat, isGroup: false, sameIdentity, messageStore, quotedMediaCache }).ok, false);
    assert.equal(messageStore.get('p1').message.conversation, 'promoção até sexta');
    assert.equal(quotedMediaCache.get(chat, 'p1').body, 'promoção até sexta');
  }

  // A participant on either side counts in ANY chat type: a DM-shaped chat id
  // whose messages name different writers is not one author.
  const dm = '5511999990000@s.whatsapp.net';
  const withParticipant = { key: { id: 'd1', remoteJid: dm, participant: alice, fromMe: false }, message: { conversation: 'x' } };
  const edit = (participant) => {
    const editMsg = { key: { id: 'e2', remoteJid: dm, fromMe: false, ...(participant ? { participant } : {}) }, message: { protocolMessage: { type: 14, key: { id: 'd1' }, editedMessage: { conversation: 'y' } } } };
    return { editMsg, edit: getMessageEdit(editMsg), chatId: dm, isGroup: false, sameIdentity };
  };
  assert.deepEqual(verifyMessageEdit({ original: withParticipant, ...edit(alice) }), { ok: true });
  assert.deepEqual(verifyMessageEdit({ original: withParticipant, ...edit(mallory) }), { ok: false, reason: 'other_author' });
  assert.deepEqual(verifyMessageEdit({ original: withParticipant, ...edit(undefined) }), { ok: false, reason: 'other_author' });
  const plain = { key: { id: 'd1', remoteJid: dm, fromMe: false }, message: { conversation: 'x' } };
  assert.deepEqual(verifyMessageEdit({ original: plain, ...edit(mallory) }), { ok: false, reason: 'other_author' });
  assert.deepEqual(verifyMessageEdit({ original: plain, ...edit(undefined) }), { ok: true });   // the plain DM
  console.log('  ✓ the Status feed, a broadcast list and a channel are many-author chats too');
}

{
  // The quote cache is rewritten only for an entry cached for the same author,
  // and an edit never creates one.
  const alice = '15550001111@s.whatsapp.net';
  const aliceLid = '99990001111@lid';
  const sameIdentity = (a, b) => [a, b].sort().join() === [alice, aliceLid].sort().join();
  const entry = { body: 'old', hasMedia: true, mediaType: 'image', mediaUrls: ['/tmp/x.jpg'], senderId: alice, fromMe: false };
  assert.equal(cacheEntryIsBy(entry, { senderId: alice, fromMe: false }), true);
  assert.equal(cacheEntryIsBy(entry, { senderId: aliceLid, fromMe: false }, sameIdentity), true);
  assert.equal(cacheEntryIsBy(entry, { senderId: aliceLid, fromMe: false }), false);
  assert.equal(cacheEntryIsBy(entry, { senderId: '15550002222@s.whatsapp.net', fromMe: false }, sameIdentity), false);
  assert.equal(cacheEntryIsBy(entry, { senderId: alice, fromMe: true }), false);
  assert.equal(cacheEntryIsBy(null, { senderId: alice, fromMe: false }), false, 'nothing cached: nothing to rewrite');
  assert.equal(cacheEntryIsBy({ body: 'old' }, { senderId: alice, fromMe: false }), false, 'an entry with no sender is nobody\'s');
  console.log('  ✓ a quote-cache entry is rewritten only for its own author');
}

{
  // The whole decision against the real stores, as the upsert handler runs it.
  const group = '120363001234567890@g.us';
  const otherGroup = '120363009999999999@g.us';
  const alice = '15550001111@s.whatsapp.net';
  const mallory = '15550002222@s.whatsapp.net';
  const guide = '5511999990000@s.whatsapp.net';
  const me = ['5521900000000@s.whatsapp.net'];

  const fresh = () => {
    const messageStore = createBoundedMessageStore(16);
    const quotedMediaCache = createQuotedMediaCache(16);
    const remember = (msg, chatId, entry) => {
      messageStore.remember(msg);
      quotedMediaCache.remember(chatId, msg.key.id, { ...entry, senderId: msg.key.participant || chatId, fromMe: Boolean(msg.key.fromMe) });
    };
    remember({ key: { id: 'said-1', remoteJid: group, participant: alice, fromMe: false }, message: { conversation: 'chego às 10h' } },
      group, { body: 'chego às 10h', hasMedia: false, mediaType: '', mediaUrls: [] });
    remember({ key: { id: 'card-1', remoteJid: guide, fromMe: false }, message: { imageMessage: { caption: 'Horário: *9:00 às 10:00 hrs*', url: 'https://cdn.example/x' } } },
      guide, { body: 'Horário: *9:00 às 10:00 hrs*', hasMedia: true, mediaType: 'image', mediaUrls: ['/cache/img_1.jpg'] });
    return { messageStore, quotedMediaCache };
  };
  const editOf = (targetId, content, key) => {
    const editMsg = { key: { id: `edit-of-${targetId}`, ...key }, message: { protocolMessage: { type: 14, key: { id: targetId }, editedMessage: content } } };
    return { editMsg, edit: getMessageEdit(editMsg), chatId: key.remoteJid, isGroup: key.remoteJid.endsWith('@g.us'), ownIds: me };
  };
  const textOf = (stores, id) => {
    const m = stores.messageStore.get(id)?.message;
    return m?.conversation ?? m?.imageMessage?.caption;
  };

  // 1. A group member edits ANOTHER member's message: nothing changes.
  let s = fresh();
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('said-1', { conversation: 'não vou mais' }, { remoteJid: group, participant: mallory, fromMe: false }) }),
    { ok: false, reason: 'other_author' });
  assert.equal(textOf(s, 'said-1'), 'chego às 10h');
  assert.equal(s.quotedMediaCache.get(group, 'said-1').body, 'chego às 10h');

  // 2. A target id that belongs to another chat: nothing changes there, and
  // no entry appears under the chat the edit was sent in.
  s = fresh();
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('card-1', { imageMessage: { caption: 'Horário: *23:00 às 23:30*' } }, { remoteJid: otherGroup, participant: mallory, fromMe: false }) }),
    { ok: false, reason: 'other_chat' });
  assert.equal(textOf(s, 'card-1'), 'Horário: *9:00 às 10:00 hrs*');
  assert.equal(s.quotedMediaCache.get(guide, 'card-1').body, 'Horário: *9:00 às 10:00 hrs*');
  assert.equal(s.quotedMediaCache.get(otherGroup, 'card-1'), null);

  // 3. A target nobody has seen: no verdict, and no cache entry is created.
  s = fresh();
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('never-seen', { conversation: 'x' }, { remoteJid: group, participant: alice, fromMe: false }) }),
    { ok: false, reason: 'unknown_original' });
  assert.equal(s.messageStore.get('never-seen'), null);
  assert.equal(s.quotedMediaCache.get(group, 'never-seen'), null);

  // 3b. Stored but not cached (the cache is its own bounded map): the store
  // takes the verified edit, the cache still gains nothing.
  s = fresh();
  s.messageStore.remember({ key: { id: 'said-2', remoteJid: group, participant: alice, fromMe: false }, message: { conversation: 'a' } });
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('said-2', { conversation: 'b' }, { remoteJid: group, participant: alice, fromMe: false }) }), { ok: true });
  assert.equal(textOf(s, 'said-2'), 'b');
  assert.equal(s.quotedMediaCache.get(group, 'said-2'), null);

  // 4. The author edits her own text...
  s = fresh();
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('said-1', { conversation: 'chego às 11h' }, { remoteJid: group, participant: alice, fromMe: false }) }), { ok: true });
  assert.equal(textOf(s, 'said-1'), 'chego às 11h');
  assert.equal(s.quotedMediaCache.get(group, 'said-1').body, 'chego às 11h');

  // ...and the guide the caption of her own image: new text, same media.
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('card-1', { imageMessage: { caption: 'Horário: *3:10 às 4:10 hrs*' } }, { remoteJid: guide, fromMe: false }) }), { ok: true });
  assert.equal(textOf(s, 'card-1'), 'Horário: *3:10 às 4:10 hrs*');
  assert.equal(s.messageStore.get('card-1').message.imageMessage.url, 'https://cdn.example/x');
  assert.deepEqual(s.quotedMediaCache.get(guide, 'card-1'),
    { body: 'Horário: *3:10 às 4:10 hrs*', hasMedia: true, mediaType: 'image', mediaUrls: ['/cache/img_1.jpg'], senderId: guide, fromMe: false });
  // The edit itself is never stored as a message.
  assert.equal(s.messageStore.get('edit-of-card-1'), null);
  assert.equal(s.quotedMediaCache.get(guide, 'edit-of-card-1'), null);

  // A cache entry written for someone else under the same key is left alone
  // even when the stored message passes.
  s = fresh();
  s.quotedMediaCache.remember(group, 'said-1', { body: 'other', hasMedia: false, mediaType: '', mediaUrls: [], senderId: mallory, fromMe: false });
  assert.deepEqual(applyIncomingEdit({ ...s, ...editOf('said-1', { conversation: 'chego às 11h' }, { remoteJid: group, participant: alice, fromMe: false }) }), { ok: true });
  assert.equal(s.quotedMediaCache.get(group, 'said-1').body, 'other');
  console.log('  ✓ an edit reaches the message store and the quote cache only from the author, in the chat');
}

// -- a reply whose original the bridge no longer holds ----------------------
//
// The store is in memory and bounded, so after a restart or a busy hour a reply
// used to go out as plain text and nothing said so. /send now reports where the
// quote came from, and a caller that kept the original's text can hand it over.
{
  const guide = '205918633500914@lid';
  const group = '120363001234567890@g.us';
  const alice = '15550001111@s.whatsapp.net';
  const card = '*The Barnstormer*\nHorário: *3:10 às 4:10 hrs*';
  const empty = () => createBoundedMessageStore(4);
  const holding = () => {
    const store = createBoundedMessageStore(4);
    store.remember({
      key: { id: 'CARD0001', remoteJid: guide, fromMe: false },
      message: { imageMessage: { caption: card, url: 'https://cdn.example/x' } },
    });
    return store;
  };
  const reply = (extra) => buildTextSendPayload('Entramos', { chatId: guide, replyTo: 'CARD0001', ...extra });

  // Store hit: exactly what it always was, and now it says so.
  let out = reply({ messageStore: holding() });
  assert.deepEqual(out.content, { text: 'Entramos' });
  assert.equal(out.options.quoted.message.imageMessage.caption, card);
  assert.equal(out.quotedFrom, 'store');
  assert.equal(out.fallbackRefused, undefined);

  // The real message always wins: a fallback offered beside it is not even looked at.
  for (const replyFallback of [{ text: 'something else entirely' }, { text: 7 }, 'junk', null]) {
    out = reply({ messageStore: holding(), replyFallback });
    assert.equal(out.quotedFrom, 'store');
    assert.equal(out.options.quoted.message.imageMessage.caption, card);
    assert.equal(out.options.quoted.message.conversation, undefined);
    assert.equal(out.fallbackRefused, undefined);
  }

  // Miss, no fallback: plain text as before, reported as unquoted.
  out = reply({ messageStore: empty() });
  assert.deepEqual(out.content, { text: 'Entramos' });
  assert.deepEqual(out.options, {});
  assert.equal(out.quotedFrom, false);
  assert.equal(out.fallbackRefused, undefined);

  // Miss with a valid fallback: the quote is built from it. A direct chat
  // needs no participant.
  out = reply({ messageStore: empty(), replyFallback: { text: card } });
  assert.equal(out.quotedFrom, 'fallback');
  assert.deepEqual(out.options, {
    quoted: { key: { remoteJid: guide, id: 'CARD0001', fromMe: false }, message: { conversation: card } },
  });
  assert.deepEqual(out.content, { text: 'Entramos' });

  // No replyTo: no quote and no outcome, whatever else is handed in.
  out = buildTextSendPayload('Entramos', { chatId: guide, messageStore: holding(), replyFallback: { text: card } });
  assert.deepEqual(out, { content: { text: 'Entramos' }, options: {} });
  for (const replyTo of [undefined, null, '']) {
    out = buildTextSendPayload('x', { chatId: guide, replyTo, messageStore: empty(), replyFallback: { text: card } });
    assert.deepEqual(out, { content: { text: 'x' }, options: {} });
  }
  console.log('  ✓ a reply reports its quote: the store first, a fallback on a miss, plain text otherwise');

  // Miss with an invalid fallback: refused as a fallback, sent plain.
  const refused = [
    [null, 'not_an_object'], ['text', 'not_an_object'], [[{ text: card }], 'not_an_object'], [7, 'not_an_object'],
    [{}, 'text'], [{ text: '' }, 'text'], [{ text: '   \n ' }, 'text'], [{ text: '\u0000\u0007\u001b' }, 'text'],
    [{ text: 7 }, 'text'], [{ text: [card] }, 'text'], [{ text: { conversation: card } }, 'text'], [{ text: null }, 'text'],
    [{ text: card, participant: '' }, 'participant'], [{ text: card, participant: null }, 'participant'],
    [{ text: card, participant: 7 }, 'participant'], [{ text: card, participant: group }, 'participant'],
    [{ text: card, participant: '15550001111:3@s.whatsapp.net' }, 'participant'],
    [{ text: card, participant: '15550001111' }, 'participant'], [{ text: card, participant: 'status@broadcast' }, 'participant'],
    [{ text: card, participant: alice + '\n' }, 'participant'], [{ text: card, participant: ' ' + alice }, 'participant'],
    [{ text: card, fromMe: true }, 'unknown_field'], [{ text: card, key: { id: 'OTHER' } }, 'unknown_field'],
    [{ text: card, message: { imageMessage: {} } }, 'unknown_field'], [{ text: card, remoteJid: group }, 'unknown_field'],
  ];
  for (const [replyFallback, reason] of refused) {
    out = reply({ messageStore: empty(), replyFallback });
    assert.deepEqual(out, { content: { text: 'Entramos' }, options: {}, quotedFrom: false, fallbackRefused: reason },
      JSON.stringify(replyFallback));
  }
  // The chat and the id must be ones a quote can be built for.
  for (const chatId of ['status@broadcast', '120363000000000001@newsletter', '5511999990000', '5511999990000:2@s.whatsapp.net',
    '1234567890@broadcast', '', undefined, 7, guide + ' ']) {
    assert.deepEqual(buildReplyFallbackQuote({ chatId, replyTo: 'CARD0001', replyFallback: { text: card } }),
      { ok: false, reason: 'chat' }, String(chatId));
  }
  for (const replyTo of ['', 'a b', 'CARD0001\n', 'x'.repeat(129), '../etc', 7, undefined, null]) {
    assert.deepEqual(buildReplyFallbackQuote({ chatId: guide, replyTo, replyFallback: { text: card } }),
      { ok: false, reason: 'message_id' }, String(replyTo));
  }
  // In a group the author has to be named: without one Baileys would
  // attribute the quote to the group itself.
  assert.deepEqual(buildReplyFallbackQuote({ chatId: group, replyTo: 'M1234567', replyFallback: { text: 'oi' } }),
    { ok: false, reason: 'participant' });
  assert.deepEqual(buildReplyFallbackQuote({ chatId: group, replyTo: 'M1234567', replyFallback: { text: 'oi', participant: alice } }),
    { ok: true, quoted: { key: { remoteJid: group, id: 'M1234567', fromMe: false, participant: alice }, message: { conversation: 'oi' } } });
  assert.deepEqual(buildReplyFallbackQuote(), { ok: false, reason: 'not_an_object' });
  console.log('  ✓ a fallback that is not a plain text for a quotable chat is refused, and the reply goes out plain');

  // The text: capped at 1,024 characters, control characters other than the
  // newline removed, nothing else touched.
  assert.equal(REPLY_FALLBACK_MAX_CHARS, 1024);
  const quotedText = (text) => buildReplyFallbackQuote({ chatId: guide, replyTo: 'CARD0001', replyFallback: { text } }).quoted.message.conversation;
  assert.equal(quotedText('x'.repeat(1024)).length, 1024);
  assert.equal(quotedText('x'.repeat(5000)), 'x'.repeat(1024));
  assert.equal(quotedText('ab' + 'x'.repeat(5000)), 'ab' + 'x'.repeat(1022));
  // Counted in characters, never cutting one in half.
  assert.equal(quotedText('🎢'.repeat(2000)), '🎢'.repeat(1024));
  assert.equal(quotedText('linha um\r\nlinha\tdois\u0000\u0007\u001b[31m\u007f\u0085\u009f fim'), 'linha um\nlinhadois[31m fim');
  assert.equal(quotedText(card), card);
  assert.equal(quotedText('às 4:10 🙌 *negrito* _it_'), 'às 4:10 🙌 *negrito* _it_');
  // Removed first, capped after: control characters do not eat the budget.
  assert.equal(quotedText('\u0001'.repeat(3000) + 'y'.repeat(1030)), 'y'.repeat(1024));
  console.log('  ✓ a fallback text is capped at 1,024 characters and loses its control characters, newline aside');

  // What /send answers.
  assert.deepEqual(sendResponseBody({ messageIds: ['A1'], replyTo: 'CARD0001', quotedFrom: 'store' }),
    { success: true, messageId: 'A1', messageIds: ['A1'], quoted: 'store' });
  assert.deepEqual(sendResponseBody({ messageIds: ['A1'], replyTo: 'CARD0001', quotedFrom: 'fallback' }),
    { success: true, messageId: 'A1', messageIds: ['A1'], quoted: 'fallback' });
  assert.deepEqual(sendResponseBody({ messageIds: ['A1', 'A2'], replyTo: 'CARD0001', quotedFrom: false }),
    { success: true, messageId: 'A2', messageIds: ['A1', 'A2'], quoted: false });
  assert.deepEqual(sendResponseBody({ messageIds: ['A1'], replyTo: 'CARD0001', quotedFrom: undefined }),
    { success: true, messageId: 'A1', messageIds: ['A1'], quoted: false });
  // No reply asked for: the answer is exactly what it was.
  for (const replyTo of [undefined, null, '']) {
    const body = sendResponseBody({ messageIds: ['A1'], replyTo, quotedFrom: undefined });
    assert.deepEqual(body, { success: true, messageId: 'A1', messageIds: ['A1'] });
    assert.equal('quoted' in body, false);
  }
  console.log('  ✓ /send says "store", "fallback" or false for a reply, and nothing for a plain send');

  // Through Baileys' own message builder (no socket): the fallback becomes a
  // native reply naming the card's id, attributed to the chat in a DM and to
  // the named participant in a group, and not marked as from another chat.
  const logger = { child: () => logger, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const me = '5521900000000:7@s.whatsapp.net';
  const built = async (chatId, payload) => (await generateWAMessage(chatId, payload.content, { ...payload.options, userJid: me, logger }))
    .message.extendedTextMessage;
  const viaFallback = await built(guide, reply({ messageStore: empty(), replyFallback: { text: card } }));
  assert.equal(viaFallback.text, 'Entramos');
  assert.equal(viaFallback.contextInfo.stanzaId, 'CARD0001');
  assert.equal(viaFallback.contextInfo.participant, guide);
  assert.equal(viaFallback.contextInfo.quotedMessage.conversation, card);
  assert.ok(!viaFallback.contextInfo.remoteJid);
  // The same reply from the store differs only in what is quoted.
  const viaStore = await built(guide, reply({ messageStore: holding() }));
  assert.equal(viaStore.contextInfo.stanzaId, viaFallback.contextInfo.stanzaId);
  assert.equal(viaStore.contextInfo.participant, viaFallback.contextInfo.participant);
  assert.equal(viaStore.contextInfo.quotedMessage.imageMessage.caption, card);
  assert.ok(!viaStore.contextInfo.remoteJid);
  const inGroup = await built(group, buildTextSendPayload('ok', {
    chatId: group, replyTo: 'M1234567', messageStore: empty(), replyFallback: { text: 'oi', participant: alice },
  }));
  assert.equal(inGroup.contextInfo.stanzaId, 'M1234567');
  assert.equal(inGroup.contextInfo.participant, alice);
  assert.ok(!inGroup.contextInfo.remoteJid);
  // Unquoted, there is no contextInfo at all: that is the plain "Entramos".
  const plain = await built(guide, reply({ messageStore: empty() }));
  assert.ok(!plain.contextInfo?.stanzaId);
  console.log('  ✓ Baileys builds a native reply from a fallback quote: card id, author, no foreign chat');
}

// -- secret-encrypted edits -------------------------------------------------
//
// WhatsApp Web sends an edit as secretEncryptedMessage { MESSAGE_EDIT }: the
// protocolMessage edit of the older form, encrypted under a key derived from
// the edited message's own secret. No real one has been captured yet, so:
//
//  - the construction (HKDF, the info string, GCM, no additional data, the
//    serialized Message inside) is pinned by three known-answer vectors made by
//    whatsmeow itself: a _test.go dropped into a copy of
//    go.mau.fi/whatsmeow@v0.0.0-20261110152934-c88388f983b4 that calls its
//    unexported generateMsgSecretKey(EncSecretMessageEdit, ...) and
//    gcmutil.Encrypt over a proto.Marshal'ed waE2E.Message;
//  - everything else is a round trip against an ENCRYPT side that exists only
//    in this file, written independently of the helper (HKDF by hand from
//    HMAC, not hkdfSync) and checked against those same vectors.
//
// What neither can show is which id forms a real client puts in the key.
{
  const decodeMessage = (bytes) => proto.Message.decode(bytes);
  // A message as Baileys delivers it: decoded protobuf, bytes as Buffers.
  const live = (content) => proto.Message.decode(proto.Message.encode(content).finish());

  const hkdfByHand = (secret, info) => {
    const prk = createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
    return createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest();
  };
  const seal = ({ secret, targetId, origSender, editor, plaintext, iv = randomBytes(12) }) => {
    const key = hkdfByHand(secret, Buffer.from(`${targetId}${origSender}${editor}Message Edit`, 'utf8'));
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    return { encPayload: Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]), encIv: iv };
  };
  // What the sending client encrypts: the edit of the older form. Its key is
  // written from the sender's side (fromMe, and the chat as the sender sees it).
  const editPlaintext = (targetId, chatAsSenderSeesIt, edited) => proto.Message.encode({
    protocolMessage: {
      key: { remoteJid: chatAsSenderSeesIt, fromMe: true, id: targetId },
      type: 14,
      editedMessage: edited,
      timestampMs: 1794787200000,
    },
  }).finish();
  const secretStanza = ({ key, targetKey, sealed, secretEncType = 2 }) => ({
    key,
    pushName: 'Guide',
    messageTimestamp: 1794787300,
    message: live({
      messageContextInfo: { messageSecret: Buffer.alloc(32, 0xee) },
      secretEncryptedMessage: { targetMessageKey: targetKey, encPayload: sealed.encPayload, encIv: sealed.encIv, secretEncType },
    }),
  });

  const contactLid = '111222333444555@lid';
  const contactPn = '5511999990000@s.whatsapp.net';
  const ownId = '5521988887777:12@s.whatsapp.net';
  const ownLid = '999888777666555:12@lid';
  const ownPn = '5521988887777@s.whatsapp.net';
  const ownHidden = '999888777666555@lid';
  const botIds = [ownPn, ownHidden];
  const people = [[contactLid, contactPn], [ownHidden, ownPn]];
  const sameIdentity = (a, b) => people.some(pair => pair.includes(a) && pair.includes(b));

  // -- known answers from whatsmeow ----------------------------------------
  const whatsmeowVectors = [
    {
      // The editor was handed to whatsmeow WITH a device (111222333444555:7@lid):
      // ToNonAD drops it before the id enters the key.
      origMsgId: '3EB0A1B2C3D4E5F60718',
      origSender: '111222333444555@lid',
      editor: '111222333444555@lid',
      editorAsReceived: '111222333444555:7@lid',
      chatAsSenderSeesIt: '999888777666555@lid',
      messageSecret: 'EBESExQVFhcYGRobHB0eHyAhIiMkJSYnKCkqKywtLi8=',
      encIv: 'oKGio6Slpqeoqaqr',
      derivedKey: 'SksAhMxMbRqQmfxTwpOFtbX6v2QJr7cIeAju/y1XpRA=',
      encPayload: 'p107PnlrgukH7zBYHligcIbK9XnHsziOaaUxJ1R+rJ3dy++KsvOpFDhX2wTjnwQk6BG2qBBLWs7Twq1Na08ds6r1/yU+dFjm9GuUpjcPmyOJh6dVYjgOfTklZrHsNprBXABvfZXaD33Y',
      plaintext: 'YlcKLQoTOTk5ODg4Nzc3NjY2NTU1QGxpZBABGhQzRUIwQTFCMkMzRDRFNUY2MDcxOBAOch0KG3doYXRzbWVvdyBzYXlzOiBlZGl0ZWQgdGV4dHiAmJ2NnjQ=',
      text: 'whatsmeow says: edited text',
      original: { conversation: 'whatsmeow says: text' },
    },
    {
      origMsgId: '3EB0FFEEDDCCBBAA9988',
      origSender: '5511999990000@s.whatsapp.net',
      editor: '5511999990000@s.whatsapp.net',
      editorAsReceived: '5511999990000@s.whatsapp.net',
      chatAsSenderSeesIt: '5521988887777@s.whatsapp.net',
      messageSecret: 'QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8=',
      encIv: 'AQIDBAUGBwgJCgsM',
      derivedKey: 'vIfgC2m2BNYi0+blMLXNvbdcu720U1ftJfIyqcZfjgc=',
      encPayload: 'q707ouPwM7nmlb7umWEG/HnESicCePDDW0Lze9EiEEEK+xdSC2S0SMJaAWhL8hVRqug7VcBe5beJdzgHMmSuNijMSgWwBba4nkIL1poV5pck3M9mZxRbUtBwYQVU50bGfQQhzJrEYqdcDs9xzxV8DmOtveOkjA==',
      plaintext: 'YmQKNgocNTUyMTk4ODg4Nzc3N0BzLndoYXRzYXBwLm5ldBABGhQzRUIwRkZFRUREQ0NCQkFBOTk4OBAOciEaHxodSG9yw6FyaW86ICozOjEwIMOgcyA0OjEwIGhycyp4gJidjZ40',
      text: 'Horário: *3:10 às 4:10 hrs*',
      original: { imageMessage: { caption: 'Horário: a confirmar', mimetype: 'image/jpeg' } },
    },
    {
      // The two ids differ (the original arrived under the phone id, the edit
      // under the @lid): this is the vector that pins their ORDER in the key,
      // and it opens on whatsmeow's second try.
      origMsgId: '3EB00102030405060708',
      origSender: '5511999990000@s.whatsapp.net',
      editor: '111222333444555@lid',
      editorAsReceived: '111222333444555@lid',
      chatAsSenderSeesIt: '999888777666555@lid',
      messageSecret: 'cHFyc3R1dnd4eXp7fH1+f4CBgoOEhYaHiImKi4yNjo8=',
      encIv: 'MzQ1Njc4OTo7PD0+',
      derivedKey: 'pfPyX5bIzy+ZUKzAff0e3SDgfkb7MaBYuvmvtbdtzIE=',
      encPayload: 'uW8pPWPu6Q0nWFFdf6xvIs2PzGnUfyhBtga1cXfWcLaBBe9VV1Ag2RvJR8ZOw29MvWaPWYffE/lH3JKOP5BvdAYNRZYxTqOHFZ2UgME1aNyxTWVQ+AFI2xtUOEQNbhsk2aBRLaJZzAEWlQVrwrzH3I1wK/4K9luh',
      plaintext: 'YmYKLQoTOTk5ODg4Nzc3NjY2NTU1QGxpZBABGhQzRUIwMDEwMjAzMDQwNTA2MDcwOBAOciwyKgoob3JkZW06IHF1ZW0gZXNjcmV2ZXUsIGRlcG9pcyBxdWVtIGVkaXRvdXiAmJ2NnjQ=',
      text: 'ordem: quem escreveu, depois quem editou',
      original: { extendedTextMessage: { text: 'ordem' } },
      secondTry: true,
    },
  ];
  for (const v of whatsmeowVectors) {
    const b64 = (text) => Buffer.from(text, 'base64');
    const msg = secretStanza({
      key: { remoteJid: v.editorAsReceived, fromMe: false, id: 'EDIT-KAT' },
      targetKey: { remoteJid: v.chatAsSenderSeesIt, fromMe: true, id: v.origMsgId },
      sealed: { encPayload: b64(v.encPayload), encIv: b64(v.encIv) },
    });
    const original = {
      key: { remoteJid: v.origSender, fromMe: false, id: v.origMsgId },
      message: live({ ...v.original, messageContextInfo: { messageSecret: b64(v.messageSecret) } }),
    };
    const out = decryptSecretMessageEdit({ msg, original, ownId, ownLid, decodeMessage });
    assert.equal(out.ok, true, out.reason);
    assert.deepEqual(out.tried, v.secondTry
      ? [{ origSender: v.editor, editor: v.editor, source: 'whatsmeow' }, { origSender: v.origSender, editor: v.editor, source: 'whatsmeow_stored' }]
      : [{ origSender: v.origSender, editor: v.editor, source: 'whatsmeow' }]);
    assert.equal(out.used, out.tried.length - 1);
    const edit = getMessageEdit(out.message);
    assert.equal(edit.targetId, v.origMsgId);
    assert.equal(edit.targetChat, v.chatAsSenderSeesIt);
    assert.equal(edit.text, v.text);
    assert.equal(out.message.key, msg.key, 'the stanza keeps its own key: it is still that sender\'s edit');
    // The encrypt side used for every round trip below is whatsmeow's too:
    // same key, same bytes on the wire.
    assert.equal(hkdfByHand(b64(v.messageSecret), Buffer.from(`${v.origMsgId}${v.origSender}${v.editor}Message Edit`)).toString('base64'), v.derivedKey);
    const resealed = seal({ secret: b64(v.messageSecret), targetId: v.origMsgId, origSender: v.origSender, editor: v.editor, plaintext: b64(v.plaintext), iv: b64(v.encIv) });
    assert.equal(resealed.encPayload.toString('base64'), v.encPayload);
  }
  console.log('  ✓ secret edits: three known-answer vectors made by whatsmeow decrypt (text, image caption; @lid, phone, one of each)');

  // -- the handler's steps, in its order -------------------------------------
  // (bridge.test.mjs pins that the live handler takes these same steps.)
  const handle = async (received, { messageStore, quotedMediaCache, alternateId, debug } = {}) => {
    let msg = received;
    const chatId = msg.key.remoteJid;
    const isGroup = chatId.endsWith('@g.us');
    let attempt = null;
    const secretEdit = getSecretMessageEdit(msg);
    if (secretEdit) {
      const original = messageStore.get(secretEdit.targetId);
      attempt = decryptSecretMessageEdit({ msg, original, ownId, ownLid, decodeMessage, alternateId });
      if (attempt.ok) {
        msg = attempt.message;
      } else if (debug?.enabled) {
        appendSecretEditCapture({ ...debug, record: buildSecretEditCapture({ msg, original, ownId, ownLid, attempt }) });
      }
    }
    const senderId = msg.key.participant || chatId;
    const event = await extractBridgeEvent({ msg, chatId, senderId, senderNumber: senderId.replace(/@.*/, ''), botIds, isGroup });
    const edit = event.isEdit ? getIncomingEdit(msg) : null;
    if (edit) {
      const verdict = applyIncomingEdit({ edit, editMsg: msg, chatId, isGroup, ownIds: botIds, sameIdentity, messageStore, quotedMediaCache });
      if (!verdict.ok && verdict.reason !== 'unknown_original') return { attempt, refused: verdict.reason };
      event.editAuthorVerified = verdict.ok;
      event.observe_only = true;
    }
    if (!event.body && !event.hasMedia && !event.quotedMediaUrls.length && !event.editUnreadable) return { attempt, dropped: 'empty', event };
    return { attempt, event };
  };

  const cardSecret = Buffer.alloc(32, 7);
  const cardImage = { url: 'https://mmg.example/card', mimetype: 'image/jpeg', mediaKey: Buffer.alloc(32, 1), caption: 'Radiator Springs Racers' };
  // A fresh pair of stores holding one image card from the contact, as the
  // handler leaves them after an ordinary message.
  const holdingCard = (cardKey = { remoteJid: contactLid, remoteJidAlt: contactPn, fromMe: false, id: 'CARD0001', addressingMode: 'lid' }, secret = cardSecret) => {
    const messageStore = createBoundedMessageStore(8);
    const quotedMediaCache = createQuotedMediaCache(8);
    const card = {
      key: cardKey,
      pushName: 'Guide',
      messageTimestamp: 1794787000,
      message: live({ imageMessage: cardImage, ...(secret ? { messageContextInfo: { messageSecret: secret } } : {}) }),
    };
    messageStore.remember(card);
    quotedMediaCache.remember(cardKey.remoteJid, cardKey.id, {
      body: cardImage.caption, hasMedia: true, mediaType: 'image', mediaUrls: ['/cache/img_card.jpg'],
      senderId: cardKey.participant || cardKey.remoteJid, fromMe: Boolean(cardKey.fromMe),
    });
    return { messageStore, quotedMediaCache, card };
  };
  const untouched = ({ messageStore, quotedMediaCache, card }) => {
    assert.equal(messageStore.get(card.key.id), card, 'the stored message is the very object it was');
    assert.equal(messageStore.get(card.key.id).message.imageMessage.caption, cardImage.caption);
    assert.equal(quotedMediaCache.get(card.key.remoteJid, card.key.id).body, cardImage.caption);
  };
  const newCaption = 'Horário: *3:10 às 4:10 hrs*';
  const captionEdit = { imageMessage: { caption: newCaption } };
  const lidDmKey = { remoteJid: contactLid, remoteJidAlt: contactPn, fromMe: false, id: 'EDIT0001', addressingMode: 'lid' };
  const targetKey = { remoteJid: ownHidden, fromMe: true, id: 'CARD0001' };
  const sealedCaption = (origSender, editor, secret = cardSecret, edited = captionEdit, chatAsSenderSeesIt = ownHidden) => seal({
    secret, targetId: 'CARD0001', origSender, editor, plaintext: editPlaintext('CARD0001', chatAsSenderSeesIt, edited),
  });
  // The same edit in the older, readable form: what the event must equal.
  const plainStanza = (key, edited, chatAsSenderSeesIt = ownHidden) => ({
    key,
    pushName: 'Guide',
    messageTimestamp: 1794787300,
    message: live({ protocolMessage: { key: { remoteJid: chatAsSenderSeesIt, fromMe: true, id: 'CARD0001' }, type: 14, editedMessage: edited, timestampMs: 1794787200000 } }),
  });
  const plainEvent = async (key, edited, chatAsSenderSeesIt) => {
    const s = holdingCard();
    return (await handle(plainStanza(key, edited, chatAsSenderSeesIt), s)).event;
  };

  // -- the live case: an image caption edited in a @lid direct chat ----------
  {
    const s = holdingCard();
    const stanza = secretStanza({ key: lidDmKey, targetKey, sealed: sealedCaption(contactLid, contactLid) });
    const out = await handle(stanza, s);
    assert.equal(out.attempt.ok, true);
    assert.deepEqual(out.attempt.tried, [{ origSender: contactLid, editor: contactLid, source: 'whatsmeow' }]);
    assert.deepEqual(out.event, await plainEvent(lidDmKey, captionEdit), 'the same event as the readable form of that edit');
    assert.equal(out.event.isEdit, true);
    assert.equal(out.event.editedMessageId, 'CARD0001');
    assert.equal(out.event.messageId, 'EDIT0001');
    assert.equal(out.event.body, newCaption);
    assert.equal(out.event.hasMedia, false, 'an edit brings no file');
    assert.equal(out.event.nativeType, 'protocolMessage');
    assert.equal(out.event.editAuthorVerified, true);
    assert.equal(out.event.observe_only, true);
    assert.equal('editUnreadable' in out.event, false);
    // As in whatsmeow, the decrypted message inherits the envelope's context
    // info when it brought none; the stanza itself is not altered.
    assert.deepEqual(Buffer.from(out.attempt.message.message.messageContextInfo.messageSecret), Buffer.alloc(32, 0xee));
    assert.deepEqual(Object.keys(stanza.message), ['messageContextInfo', 'secretEncryptedMessage']);
    // Applied as the readable form is: new caption, the media it always had.
    const stored = s.messageStore.get('CARD0001');
    assert.equal(stored.message.imageMessage.caption, newCaption);
    assert.equal(stored.message.imageMessage.url, cardImage.url);
    assert.deepEqual(Buffer.from(stored.message.imageMessage.mediaKey), cardImage.mediaKey);
    assert.deepEqual(s.quotedMediaCache.get(contactLid, 'CARD0001'), {
      body: newCaption, hasMedia: true, mediaType: 'image', mediaUrls: ['/cache/img_card.jpg'], senderId: contactLid, fromMe: false,
    });
    // The edit is not a message of its own, and the card keeps its secret: a
    // second edit of it decrypts too.
    assert.equal(s.messageStore.get('EDIT0001'), null);
    const again = await handle(secretStanza({
      key: { ...lidDmKey, id: 'EDIT0002' }, targetKey,
      sealed: sealedCaption(contactLid, contactLid, cardSecret, { imageMessage: { caption: 'Horário: *3:40 às 4:40 hrs*' } }),
    }), s);
    assert.equal(again.event.body, 'Horário: *3:40 às 4:40 hrs*');
    assert.equal(s.messageStore.get('CARD0001').message.imageMessage.caption, 'Horário: *3:40 às 4:40 hrs*');
    console.log('  ✓ secret edits: an image-caption edit in a @lid chat decrypts into the event and the store change of a readable edit');
  }

  // -- a text edit, and a phone-addressed chat --------------------------------
  {
    const textKey = { remoteJid: contactPn, remoteJidAlt: contactLid, fromMe: false, id: 'SAID0001', addressingMode: 'pn' };
    const messageStore = createBoundedMessageStore(8);
    const quotedMediaCache = createQuotedMediaCache(8);
    messageStore.remember({ key: textKey, message: live({ conversation: 'chego às 10', messageContextInfo: { messageSecret: cardSecret } }) });
    quotedMediaCache.remember(contactPn, 'SAID0001', { body: 'chego às 10', hasMedia: false, mediaType: '', mediaUrls: [], senderId: contactPn, fromMe: false });
    const editKey = { ...textKey, id: 'EDIT0003' };
    const edited = { conversation: 'chego às 11' };
    const sealed = seal({ secret: cardSecret, targetId: 'SAID0001', origSender: contactPn, editor: contactPn, plaintext: editPlaintext('SAID0001', ownPn, edited) });
    const out = await handle(secretStanza({ key: editKey, targetKey: { remoteJid: ownPn, fromMe: true, id: 'SAID0001' }, sealed }), { messageStore, quotedMediaCache });
    assert.deepEqual(out.attempt.tried, [{ origSender: contactPn, editor: contactPn, source: 'whatsmeow' }]);
    assert.equal(out.event.body, 'chego às 11');
    assert.equal(out.event.editedMessageId, 'SAID0001');
    assert.equal(out.event.editAuthorVerified, true);
    assert.equal(messageStore.get('SAID0001').message.conversation, 'chego às 11');
    assert.equal(quotedMediaCache.get(contactPn, 'SAID0001').body, 'chego às 11');
    // The readable form of this edit gives the same event.
    const other = createBoundedMessageStore(8);
    other.remember({ key: textKey, message: live({ conversation: 'chego às 10' }) });
    const readable = await handle({
      key: editKey, pushName: 'Guide', messageTimestamp: 1794787300,
      message: live({ protocolMessage: { key: { remoteJid: ownPn, fromMe: true, id: 'SAID0001' }, type: 14, editedMessage: edited } }),
    }, { messageStore: other, quotedMediaCache: createQuotedMediaCache(8) });
    assert.deepEqual(out.event, readable.event);
    console.log('  ✓ secret edits: a text edit in a phone-addressed chat decrypts the same way');
  }

  // -- the same person under two ids: the order of the alternates -------------
  {
    // (original sender, edit sender) the sending client may have used, the
    // stanza arriving @lid-addressed with the phone id beside it.
    const sourceOf = async (origSender, editor, { cardKey, alternateId, key = lidDmKey } = {}) => {
      const s = holdingCard(cardKey);
      const out = await handle(secretStanza({ key, targetKey, sealed: sealedCaption(origSender, editor) }), { ...s, alternateId });
      return { out, s };
    };
    // whatsmeow's second try: the original arrived under the phone id (its
    // secret was "stored" under it), the edit under the @lid.
    const pnCard = { remoteJid: contactPn, fromMe: false, id: 'CARD0001', addressingMode: 'pn' };
    let { out } = await sourceOf(contactPn, contactLid, { cardKey: pnCard, key: { remoteJid: contactLid, fromMe: false, id: 'EDIT0001', addressingMode: 'lid' } });
    assert.deepEqual(out.attempt.tried, [
      { origSender: contactLid, editor: contactLid, source: 'whatsmeow' },
      { origSender: contactPn, editor: contactLid, source: 'whatsmeow_stored' },
    ]);
    assert.equal(out.event.body, newCaption);
    assert.equal(out.event.editAuthorVerified, true, 'a phone id and its @lid are one author');
    // Beyond whatsmeow: both ids in the form the stanza did not use.
    ({ out } = await sourceOf(contactPn, contactPn));
    assert.deepEqual(out.attempt.tried, [
      { origSender: contactLid, editor: contactLid, source: 'whatsmeow' },
      { origSender: contactPn, editor: contactPn, source: 'alternate' },
    ]);
    assert.equal(out.event.body, newCaption);
    // ...and the mixed pairs last: four combinations for two ids, no more.
    ({ out } = await sourceOf(contactLid, contactPn));
    assert.deepEqual(out.attempt.tried.map(t => `${t.origSender.split('@')[1]}/${t.editor.split('@')[1]}:${t.source}`), [
      'lid/lid:whatsmeow', 's.whatsapp.net/s.whatsapp.net:alternate', 's.whatsapp.net/lid:alternate', 'lid/s.whatsapp.net:alternate',
    ]);
    assert.equal(out.event.body, newCaption);
    // A phone id neither stanza carries comes from the mapping files, and
    // they are read only once everything the stanzas carry has failed.
    const bareLidKey = { remoteJid: contactLid, fromMe: false, id: 'EDIT0001', addressingMode: 'lid' };
    const bareCard = { remoteJid: contactLid, fromMe: false, id: 'CARD0001', addressingMode: 'lid' };
    const asked = [];
    const alternateId = (id) => { asked.push(id); return id === contactLid ? contactPn : ''; };
    ({ out } = await sourceOf(contactLid, contactLid, { cardKey: bareCard, key: bareLidKey, alternateId }));
    assert.equal(out.attempt.ok, true);
    assert.deepEqual(asked, [], 'not asked when the ids as received work');
    ({ out } = await sourceOf(contactPn, contactPn, { cardKey: bareCard, key: bareLidKey, alternateId }));
    assert.deepEqual(asked, [contactLid, contactLid]);
    assert.deepEqual(out.attempt.tried, [
      { origSender: contactLid, editor: contactLid, source: 'whatsmeow' },
      { origSender: contactPn, editor: contactPn, source: 'mapped' },
    ]);
    assert.equal(out.event.body, newCaption);
    let s;
    ({ out, s } = await sourceOf(contactPn, contactPn, { cardKey: bareCard, key: bareLidKey }));
    assert.equal(out.attempt.reason, 'auth_failed', 'without a mapping that id is simply not known');
    assert.equal(out.event.editUnreadable, true);
    untouched(s);
    // A mapping that throws or answers nonsense adds nothing.
    ({ out } = await sourceOf(contactPn, contactPn, { cardKey: bareCard, key: bareLidKey, alternateId: () => { throw new Error('disk'); } }));
    assert.equal(out.attempt.reason, 'auth_failed');
    ({ out } = await sourceOf(contactPn, contactPn, { cardKey: bareCard, key: bareLidKey, alternateId: () => '120363001234567890@g.us' }));
    assert.deepEqual(out.attempt.tried, [{ origSender: contactLid, editor: contactLid, source: 'whatsmeow' }]);
    console.log('  ✓ secret edits: whatsmeow\'s two tries first, then the other id of each side, same form before mixed, mapping last');
  }

  // -- our own edit, made on the phone ----------------------------------------
  {
    const ownCard = { remoteJid: contactLid, fromMe: true, id: 'CARD0001', addressingMode: 'lid' };
    const ownEditKey = { remoteJid: contactLid, fromMe: true, id: 'EDIT0001', addressingMode: 'lid' };
    const ownTarget = { remoteJid: contactLid, fromMe: true, id: 'CARD0001' };
    // The chat as the sender sees it is, for our own edit, the contact's.
    const ownSealed = (origSender, editor, chat = contactLid) => sealedCaption(origSender, editor, cardSecret, captionEdit, chat);
    const s = holdingCard(ownCard);
    let out = await handle(secretStanza({ key: ownEditKey, targetKey: ownTarget, sealed: ownSealed(ownHidden, ownHidden) }), s);
    assert.deepEqual(out.attempt.tried, [{ origSender: ownHidden, editor: ownHidden, source: 'whatsmeow' }], 'our ids enter the key without the device');
    assert.equal(out.event.body, newCaption);
    assert.equal(out.event.editAuthorVerified, true);
    assert.equal(s.messageStore.get('CARD0001').message.imageMessage.caption, newCaption);
    // A phone-addressed stanza starts from our phone id instead.
    const t = holdingCard({ ...ownCard, remoteJid: contactPn, addressingMode: 'pn' });
    out = await handle(secretStanza({
      key: { remoteJid: contactPn, fromMe: true, id: 'EDIT0001', addressingMode: 'pn' },
      targetKey: { ...ownTarget, remoteJid: contactPn }, sealed: ownSealed(ownPn, ownPn, contactPn),
    }), t);
    assert.equal(out.event.editAuthorVerified, true);
    assert.deepEqual(out.attempt.tried, [{ origSender: ownPn, editor: ownPn, source: 'whatsmeow' }]);
    // The other of our two ids is one alternate away.
    const u = holdingCard(ownCard);
    out = await handle(secretStanza({ key: ownEditKey, targetKey: ownTarget, sealed: ownSealed(ownPn, ownPn) }), u);
    assert.deepEqual(out.attempt.tried.map(x => x.source), ['whatsmeow', 'alternate']);
    assert.equal(out.event.body, newCaption);
    console.log('  ✓ secret edits: our own edit is derived from our own id, in the form the stanza was addressed with');
  }

  // -- a group: the author check still decides ---------------------------------
  {
    const group = '120363001234567890@g.us';
    const bobLid = '222333444555666@lid';
    const bobPn = '5511988880000@s.whatsapp.net';
    const malloryLid = '333444555666777@lid';
    const groupCard = { remoteJid: group, participant: bobLid, participantAlt: bobPn, fromMe: false, id: 'CARD0001', addressingMode: 'lid' };
    const groupTarget = { remoteJid: group, fromMe: true, id: 'CARD0001' };
    const groupEdit = (who, sealed) => secretStanza({
      key: { remoteJid: group, participant: who, fromMe: false, id: 'EDIT0001', addressingMode: 'lid' }, targetKey: groupTarget, sealed,
    });
    const sealedBy = (origSender, editor, edited = captionEdit) => seal({
      secret: cardSecret, targetId: 'CARD0001', origSender, editor, plaintext: editPlaintext('CARD0001', group, edited),
    });
    // The author edits: decrypted, verified, applied.
    const s = holdingCard(groupCard);
    let out = await handle(groupEdit(bobLid, sealedBy(bobLid, bobLid)), s);
    assert.deepEqual(out.attempt.tried, [{ origSender: bobLid, editor: bobLid, source: 'whatsmeow' }]);
    assert.equal(out.event.body, newCaption);
    assert.equal(out.event.editAuthorVerified, true);
    assert.equal(out.event.isGroup, true);
    assert.equal(s.messageStore.get('CARD0001').message.imageMessage.caption, newCaption);
    // Every member holds the card's secret. Mallory encrypts an "edit" of
    // Bob's card with her own id on both sides, exactly as step 1 derives it:
    // it DECRYPTS. It is refused all the same, as the readable form is.
    const forged = { imageMessage: { caption: 'Horário: *23:00 às 23:30*' } };
    const t = holdingCard(groupCard);
    out = await handle(groupEdit(malloryLid, sealedBy(malloryLid, malloryLid, forged)), t);
    assert.equal(out.attempt.ok, true, 'decryption alone says nothing about who may edit');
    assert.equal(out.refused, 'other_author');
    assert.equal(out.event, undefined, 'neither applied nor delivered');
    untouched(t);
    // The same holds when she guesses Bob's id for the original sender.
    out = await handle(groupEdit(malloryLid, sealedBy(bobLid, malloryLid, forged)), t);
    assert.equal(out.attempt.ok, true);
    assert.equal(out.refused, 'other_author');
    untouched(t);
    // An edit she cannot even encrypt properly is refused too, not delivered
    // as "unreadable": the envelope alone says whose message it claims.
    out = await handle(groupEdit(malloryLid, { encPayload: randomBytes(64), encIv: randomBytes(12) }), t);
    assert.equal(out.attempt.reason, 'auth_failed');
    assert.equal(out.refused, 'other_author');
    untouched(t);
    // From a direct chat, naming a message of another chat by id.
    out = await handle(secretStanza({
      key: { remoteJid: malloryLid, fromMe: false, id: 'EDIT0009', addressingMode: 'lid' },
      targetKey: { remoteJid: ownHidden, fromMe: true, id: 'CARD0001' },
      sealed: seal({ secret: cardSecret, targetId: 'CARD0001', origSender: malloryLid, editor: malloryLid, plaintext: editPlaintext('CARD0001', ownHidden, forged) }),
    }), t);
    assert.equal(out.attempt.ok, true);
    assert.equal(out.refused, 'other_chat');
    untouched(t);
    console.log('  ✓ secret edits: an edit that decrypts but is not its author\'s is refused as before, in a group and across chats');
  }

  // -- an edit that cannot be read ----------------------------------------------
  {
    const unreadable = async (stanza, s, reason, verified) => {
      const out = await handle(stanza, s);
      assert.equal(out.attempt.ok, false);
      assert.equal(out.attempt.reason, reason);
      assert.ok(out.attempt.tried.length <= SECRET_EDIT_MAX_CANDIDATES);
      const { event } = out;
      assert.ok(event, `${reason}: delivered`);
      assert.equal(event.isEdit, true);
      assert.equal(event.editedMessageId, 'CARD0001');
      assert.equal(event.editUnreadable, true);
      assert.equal(event.body, '');
      assert.equal(event.hasMedia, false);
      assert.deepEqual(event.mediaUrls, []);
      assert.equal(event.nativeType, 'secretEncryptedMessage');
      assert.equal(event.messageId, stanza.key.id);
      assert.equal(event.editAuthorVerified, verified, `${reason}: the flag the readable form would carry`);
      assert.equal(event.observe_only, true, 'to the hooks and nothing else');
      if (s.card) untouched(s);
      assert.equal(s.messageStore.get(stanza.key.id), null, 'and it is not a message of its own');
      return out;
    };
    const good = () => sealedCaption(contactLid, contactLid);
    const stanzaOf = (sealed, key = lidDmKey) => secretStanza({ key, targetKey, sealed });

    // The card's secret is not the one the edit was encrypted under.
    await unreadable(stanzaOf(good()), holdingCard(undefined, Buffer.alloc(32, 9)), 'auth_failed', true);
    // One bit of the payload, of the tag, or of the IV changed on the way.
    for (const tamper of [
      (x) => { x.encPayload[3] ^= 1; },
      (x) => { x.encPayload[x.encPayload.length - 1] ^= 1; },
      (x) => { x.encIv[0] ^= 1; },
    ]) {
      const sealed = good();
      tamper(sealed);
      const out = await unreadable(stanzaOf(sealed), holdingCard(), 'auth_failed', true);
      assert.equal(out.attempt.tried.length, 4, 'every id the stanzas carry, then it stops');
    }
    // The card is not held (a restart, or too long ago): nothing to compare
    // the author with either, so it is flagged as the readable form is.
    const empty = { messageStore: createBoundedMessageStore(8), quotedMediaCache: createQuotedMediaCache(8) };
    const gone = await unreadable(stanzaOf(good()), empty, 'unknown_original', false);
    assert.deepEqual(gone.attempt.tried, []);
    assert.equal(empty.quotedMediaCache.get(contactLid, 'CARD0001'), null, 'no cache entry is created');
    // The card is held and never carried a secret, or carries a broken one.
    await unreadable(stanzaOf(good()), holdingCard(undefined, null), 'no_message_secret', true);
    await unreadable(stanzaOf(good()), holdingCard(undefined, Buffer.alloc(31, 7)), 'bad_message_secret', true);
    // Fields that cannot be what they claim.
    await unreadable(stanzaOf({ ...good(), encIv: randomBytes(11) }), holdingCard(), 'malformed', true);
    await unreadable(stanzaOf({ ...good(), encIv: Buffer.alloc(0) }), holdingCard(), 'malformed', true);
    await unreadable(stanzaOf({ ...good(), encPayload: randomBytes(15) }), holdingCard(), 'malformed', true);
    await unreadable(stanzaOf({ ...good(), encPayload: Buffer.alloc(0) }), holdingCard(), 'malformed', true);
    // It decrypts, and is not an edit of this card.
    const sealPlain = (plaintext) => seal({ secret: cardSecret, targetId: 'CARD0001', origSender: contactLid, editor: contactLid, plaintext });
    let out = await unreadable(stanzaOf(sealPlain(proto.Message.encode({ conversation: 'not an edit' }).finish())), holdingCard(), 'not_an_edit', true);
    assert.deepEqual(out.attempt.decryptedKeys, ['conversation']);
    assert.equal(out.attempt.used, 0);
    // (a protocolMessage of another kind naming the card, or an edit with no content, included)
    const revoke = proto.Message.encode({ protocolMessage: { key: { remoteJid: ownHidden, fromMe: true, id: 'CARD0001' }, type: 0 } }).finish();
    await unreadable(stanzaOf(sealPlain(revoke)), holdingCard(), 'not_an_edit', true);
    const hollow = proto.Message.encode({ protocolMessage: { key: { remoteJid: ownHidden, fromMe: true, id: 'CARD0001' }, type: 14 } }).finish();
    await unreadable(stanzaOf(sealPlain(hollow)), holdingCard(), 'not_an_edit', true);
    out = await unreadable(stanzaOf(sealPlain(editPlaintext('ANOTHER1', ownHidden, captionEdit))), holdingCard(), 'target_mismatch', true);
    assert.deepEqual(out.attempt.decryptedKeys, ['protocolMessage']);
    await unreadable(stanzaOf(sealPlain(Buffer.from([0xff, 0xff, 0xff]))), holdingCard(), 'undecodable', true);
    // Ids piled into both keys and a talkative mapping cannot turn the tries
    // into a search: eight combinations, each once, and it stops.
    out = decryptSecretMessageEdit({
      msg: stanzaOf(good(), { remoteJid: contactLid, remoteJidAlt: contactPn, participantAlt: '111222333444555@hosted.lid', fromMe: false, id: 'EDIT0001' }),
      original: {
        key: { remoteJid: '444555666777888@lid', remoteJidAlt: '5511966660000@s.whatsapp.net', participantAlt: '5511966660000@hosted', fromMe: false, id: 'CARD0001' },
        message: live({ conversation: 'x', messageContextInfo: { messageSecret: Buffer.alloc(32, 9) } }),
      },
      ownId, ownLid, decodeMessage,
      alternateId: (id) => `${id.split('@')[0]}9@lid`,
    });
    assert.equal(out.reason, 'auth_failed');
    assert.equal(SECRET_EDIT_MAX_CANDIDATES, 8);
    assert.equal(out.tried.length, 8);
    assert.equal(new Set(out.tried.map(t => `${t.origSender}|${t.editor}`)).size, 8);
    assert.deepEqual(out.tried.slice(0, 2).map(t => t.source), ['whatsmeow', 'whatsmeow_stored']);
    // A stanza that names no person as its sender.
    out = decryptSecretMessageEdit({
      msg: stanzaOf(good(), { remoteJid: '120363001234567890@newsletter', fromMe: false, id: 'EDIT0001' }),
      original: holdingCard().card, ownId, ownLid, decodeMessage,
    });
    assert.equal(out.reason, 'no_sender');

    // An inner edit that names no message is an edit of the envelope's.
    const nameless = proto.Message.encode({ protocolMessage: { type: 14, editedMessage: captionEdit } }).finish();
    const s = holdingCard();
    out = await handle(stanzaOf(sealPlain(nameless)), s);
    assert.equal(out.event.body, newCaption);
    assert.equal(out.event.editedMessageId, 'CARD0001');
    assert.equal(out.event.editAuthorVerified, true);
    assert.equal(s.messageStore.get('CARD0001').message.imageMessage.caption, newCaption);

    // The unreadable descriptor can never be applied, whoever calls.
    const t = holdingCard();
    const descriptor = getIncomingEdit(stanzaOf(good()));
    assert.deepEqual(descriptor, { targetId: 'CARD0001', targetChat: ownHidden, text: '', content: {}, unreadable: true });
    assert.equal(applyMessageEdit(t.card, descriptor), t.card);
    assert.deepEqual(applyIncomingEdit({ edit: descriptor, editMsg: stanzaOf(good()), chatId: contactLid, ownIds: botIds, sameIdentity, ...t }), { ok: true });
    untouched(t);
    console.log('  ✓ secret edits: wrong secret, tampering, no original, no secret, bad fields: one unreadable edit event, nothing applied');
  }

  // -- secret-encrypted messages of another kind -------------------------------
  {
    // EVENT_EDIT 1, POLL_EDIT 4, POLL_ADD_OPTION 5 (the last two unknown to
    // this Baileys' proto, so they arrive as bare numbers), and none at all.
    for (const secretEncType of [1, 4, 5, 0, undefined]) {
      const s = holdingCard();
      const stanza = secretStanza({ key: lidDmKey, targetKey, sealed: sealedCaption(contactLid, contactLid), ...(secretEncType === undefined ? { secretEncType: null } : { secretEncType }) });
      assert.equal(getSecretMessageEdit(stanza), null);
      assert.equal(getIncomingEdit(stanza), null);
      assert.equal(decryptSecretMessageEdit({ msg: stanza, original: s.card, ownId, ownLid, decodeMessage }).reason, 'not_message_edit');
      const out = await handle(stanza, s);
      assert.equal(out.attempt, null, 'not even attempted');
      assert.equal(out.dropped, 'empty', 'dropped as it always was');
      for (const field of ['isEdit', 'editedMessageId', 'editUnreadable', 'editAuthorVerified', 'observe_only']) {
        assert.equal(field in out.event, false, field);
      }
      assert.equal(out.event.body, '');
      assert.equal(out.event.nativeType, '');
      untouched(s);
    }
    // By name, as a JSON dump of a message carries the enum.
    const named = secretStanza({ key: lidDmKey, targetKey, sealed: sealedCaption(contactLid, contactLid) });
    const dumped = { ...named, message: JSON.parse(JSON.stringify(named.message)) };
    assert.equal(dumped.message.secretEncryptedMessage.secretEncType, 'MESSAGE_EDIT');
    assert.equal(typeof dumped.message.secretEncryptedMessage.encPayload, 'string');
    assert.equal(getSecretMessageEdit(dumped).targetId, 'CARD0001');
    assert.equal(getMessageEdit(decryptSecretMessageEdit({ msg: dumped, original: holdingCard().card, ownId, ownLid, decodeMessage }).message).text, newCaption);
    // One that names no message is not an edit of anything.
    assert.equal(getSecretMessageEdit(secretStanza({ key: lidDmKey, targetKey: { remoteJid: ownHidden, fromMe: true }, sealed: sealedCaption(contactLid, contactLid) })), null);
    // Inside a disappearing-messages envelope it is found all the same.
    const wrapped = { ...named, message: { ephemeralMessage: { message: named.message } } };
    assert.equal(getSecretMessageEdit(wrapped).targetId, 'CARD0001');
    assert.equal(getMessageEdit(decryptSecretMessageEdit({ msg: wrapped, original: holdingCard().card, ownId, ownLid, decodeMessage }).message).text, newCaption);
    console.log('  ✓ secret edits: an event or poll edit, or one with no type, is left exactly as it was');
  }

  // -- the debug capture ---------------------------------------------------------
  {
    const dir = mkdtempSync(path.join(tmpdir(), 'hermes-wa-secret-edit-'));
    const file = path.join(dir, 'secret-edit-debug.jsonl');
    const linesOf = () => readFileSync(file, 'utf8').split('\n').filter(Boolean);
    // An edit encrypted with ids the bridge has no way to know.
    const strangerPn = '5511977770000@s.whatsapp.net';
    const failing = () => secretStanza({ key: lidDmKey, targetKey, sealed: sealedCaption(strangerPn, strangerPn) });

    // Off (normal operation): nothing is written, whatever fails.
    let out = await handle(failing(), { ...holdingCard(), debug: { enabled: false, file } });
    assert.equal(out.event.editUnreadable, true);
    assert.equal(existsSync(file), false);
    assert.equal(appendSecretEditCapture({ enabled: false, file, record: { a: 1 } }), false);
    assert.equal(appendSecretEditCapture({ file, record: { a: 1 } }), false);
    assert.equal(existsSync(file), false);
    // An edit that decrypts is never captured, debug or not.
    out = await handle(secretStanza({ key: lidDmKey, targetKey, sealed: sealedCaption(contactLid, contactLid) }), { ...holdingCard(), debug: { enabled: true, file } });
    assert.equal(out.event.body, newCaption);
    assert.equal(existsSync(file), false);

    // On, and it fails: one line, readable by its owner only.
    const stanza = failing();
    const s = holdingCard();
    out = await handle(stanza, { ...s, debug: { enabled: true, file } });
    assert.equal(out.attempt.reason, 'auth_failed');
    assert.equal(linesOf().length, 1);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const record = JSON.parse(linesOf()[0]);
    assert.deepEqual(Object.keys(record), [
      'at', 'reason', 'key', 'messageTimestamp', 'messageKeys', 'contextInfoKeys', 'messageSecret', 'secretEncType',
      'targetMessageKey', 'encPayload', 'encIv', 'original', 'own', 'tried',
    ]);
    assert.deepEqual(Object.keys(record.original), ['key', 'messageTimestamp', 'messageKeys', 'contextInfoKeys', 'messageSecret']);
    assert.deepEqual(record.contextInfoKeys, ['messageSecret']);
    assert.equal(record.messageSecret, Buffer.alloc(32, 0xee).toString('base64'), 'the edit stanza\'s own secret, should the scheme turn out to use it');
    assert.deepEqual(record.original.contextInfoKeys, ['messageSecret']);
    assert.equal(record.reason, 'auth_failed');
    assert.deepEqual(record.key, lidDmKey, 'the incoming key, every field');
    assert.deepEqual(record.messageKeys, ['messageContextInfo', 'secretEncryptedMessage']);
    assert.equal(record.secretEncType, 2);
    assert.deepEqual(record.targetMessageKey, targetKey);
    assert.equal(record.encPayload, Buffer.from(stanza.message.secretEncryptedMessage.encPayload).toString('base64'));
    assert.equal(record.encIv, Buffer.from(stanza.message.secretEncryptedMessage.encIv).toString('base64'));
    assert.deepEqual(record.original.key, s.card.key);
    assert.equal(record.original.messageSecret, cardSecret.toString('base64'));
    assert.deepEqual(record.original.messageKeys, ['imageMessage', 'messageContextInfo']);
    assert.deepEqual(record.own, { id: ownId, lid: ownLid });
    assert.deepEqual(record.tried, out.attempt.tried);
    assert.equal(record.tried.length, 4);
    assert.equal(JSON.stringify(record).includes(cardImage.caption), false, 'no message text');
    // It is enough to redo the derivation offline: rebuilt from the line alone
    // (base64 text and all), the edit opens once the missing id is supplied.
    const replay = decryptSecretMessageEdit({
      msg: { key: record.key, message: { secretEncryptedMessage: { targetMessageKey: record.targetMessageKey, encPayload: record.encPayload, encIv: record.encIv, secretEncType: record.secretEncType } } },
      original: { key: record.original.key, message: { messageContextInfo: { messageSecret: record.original.messageSecret } } },
      ownId: record.own.id, ownLid: record.own.lid, decodeMessage,
      alternateId: () => strangerPn,
    });
    assert.equal(replay.ok, true);
    assert.equal(getMessageEdit(replay.message).text, newCaption);

    // With no original held there is still a line, saying so.
    out = await handle(failing(), { messageStore: createBoundedMessageStore(8), quotedMediaCache: createQuotedMediaCache(8), debug: { enabled: true, file } });
    assert.equal(JSON.parse(linesOf()[1]).original, null);
    // A card that came without a secret shows as exactly that.
    const bare = path.join(dir, 'bare.jsonl');
    await handle(failing(), { ...holdingCard(undefined, null), debug: { enabled: true, file: bare } });
    const bareRecord = JSON.parse(readFileSync(bare, 'utf8'));
    assert.equal(bareRecord.reason, 'no_message_secret');
    assert.equal(bareRecord.original.messageSecret, null);
    assert.deepEqual(bareRecord.original.contextInfoKeys, []);
    assert.equal(JSON.parse(linesOf()[1]).reason, 'unknown_original');
    // What decrypted to something unexpected says which combination opened it
    // and the field names that came out.
    const odd = seal({ secret: cardSecret, targetId: 'CARD0001', origSender: contactLid, editor: contactLid, plaintext: proto.Message.encode({ conversation: 'segredo' }).finish() });
    await handle(secretStanza({ key: lidDmKey, targetKey, sealed: odd }), { ...holdingCard(), debug: { enabled: true, file } });
    const oddRecord = JSON.parse(linesOf()[2]);
    assert.equal(oddRecord.reason, 'not_an_edit');
    assert.equal(oddRecord.used, 0);
    assert.deepEqual(oddRecord.decryptedKeys, ['conversation']);
    assert.equal(linesOf()[2].includes('segredo'), false);

    // Never more than the cap, however many fail.
    assert.equal(SECRET_EDIT_CAPTURE_LIMIT, 50);
    for (let i = 0; i < 60; i++) {
      await handle(failing(), { ...holdingCard(), debug: { enabled: true, file } });
    }
    assert.equal(linesOf().length, 50);
    assert.equal(appendSecretEditCapture({ enabled: true, file, record: { a: 1 } }), false);
    assert.equal(linesOf().length, 50);
    // A file that was left readable by others is closed before it grows.
    const loose = path.join(dir, 'loose.jsonl');
    writeFileSync(loose, '{"old":1}\n', { mode: 0o644 });
    chmodSync(loose, 0o644);
    assert.equal(appendSecretEditCapture({ enabled: true, file: loose, record: { a: 1 }, limit: 2 }), true);
    assert.equal(statSync(loose).mode & 0o777, 0o600);
    assert.equal(appendSecretEditCapture({ enabled: true, file: loose, record: { a: 2 }, limit: 2 }), false);
    // A capture that cannot be written never fails the message.
    assert.equal(appendSecretEditCapture({ enabled: true, file: path.join(dir, 'missing', 'x.jsonl'), record: { a: 1 } }), false);
    console.log('  ✓ secret edits: the debug capture is written only when switched on, 0600, at most 50 lines, enough to replay offline');
  }
}

console.log('\n✅ All WhatsApp native bridge helper tests passed.');
