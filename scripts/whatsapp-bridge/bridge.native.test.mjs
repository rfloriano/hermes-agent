/**
 * Unit tests for WhatsApp-native bridge payload helpers.
 *
 * These tests avoid importing bridge.js because that file starts an HTTP
 * server and Baileys socket at module load. Keep the helper module pure.
 */

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateWAMessage, getAggregateVotesInPollMessage } from '@whiskeysockets/baileys';

import {
  addMentions,
  applyIncomingEdit,
  applyMessageEdit,
  buildPollPayload,
  buildReplyFallbackQuote,
  buildTextSendPayload,
  cacheEntryIsBy,
  createBoundedMessageStore,
  createQuotedMediaCache,
  extractBridgeEvent,
  getMessageEdit,
  inboundReadReceiptKeys,
  isMultiAuthorChat,
  mediaPayloadForFile,
  pollCreationMessageFromPayload,
  pollUpdateForAggregation,
  REPLY_FALLBACK_MAX_CHARS,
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

console.log('\n✅ All WhatsApp native bridge helper tests passed.');
