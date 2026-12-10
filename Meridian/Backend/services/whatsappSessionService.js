const path = require('path');
const fs = require('fs');
const QRCode = require('qrcode');
const leadIngestService = require('./leadIngestService');

/**
 * WhatsApp Web session lifecycle (REQ-12.1, 12.2, 12.3, 12.7, 12.8).
 *
 * Uses whatsapp-web.js, which drives a real Chrome against web.whatsapp.com.
 * SRS 3.5 names the library and acknowledges what it costs: "The WhatsApp
 * integration uses an unofficial library (whatsapp-web.js) and one shared
 * session. It may break when WhatsApp changes its web client."
 *
 * One point the SRS does not state and the report should: automating WhatsApp
 * Web is against Meta's terms, and the number used can be banned. Use a
 * secondary number, never a primary personal one.
 *
 *
 * HOW REQ-12.7 IS ENFORCED, NOT JUST PROMISED
 *
 * "The system shall be read-only and shall never send a WhatsApp message" is a
 * High-priority requirement, and "we simply never call sendMessage" is a weak
 * way to meet it — one careless line in a later module breaks it silently, and
 * on WhatsApp a wrongly-sent message cannot be recalled.
 *
 * So once the client is ready, every sending method on it is REPLACED with a
 * function that throws (see enforceReadOnly). Any attempt to send — from here,
 * from a future module, from a mistake — fails loudly with a message naming
 * REQ-12.7 instead of reaching a real person. The guarantee is in the object
 * itself rather than in anyone's discipline.
 *
 *
 * STATE LIVES IN MEMORY ON PURPOSE
 *
 * There is one session for the whole deployment (SRS 3.5), so the client lives
 * in a module-level variable. A restart loses the in-memory status but NOT the
 * login: LocalAuth persists the WhatsApp credentials to disk, so the session
 * resumes without a new QR scan. REQ-12.8's "require a new QR scan" applies to
 * a disconnect or an auth failure, which is when the stored data is deleted.
 */

const SESSION_DIR = path.join(__dirname, '..', '.wwebjs_auth');

// Names of every method whatsapp-web.js exposes that can put something into
// someone else's chat. Listed explicitly rather than filtered by prefix, so a
// new method in a library update fails closed at review rather than silently
// becoming available.
const SENDING_METHODS = [
  'sendMessage',
  'sendSeen',
  'sendPresenceAvailable',
  'sendPresenceUnavailable',
  'createGroup',
  'acceptInvite',
  'setStatus',
  'setDisplayName',
  'archiveChat',
  'unarchiveChat',
  'pinChat',
  'unpinChat',
  'muteChat',
  'unmuteChat',
  'markChatUnread',
];

const state = {
  client: null,
  status: 'disconnected', // disconnected | starting | qr | authenticated | ready | auth_failed
  qrDataUrl: null,
  qrGeneratedAt: null,
  lastError: null,
  readyAt: null,
  me: null,
  monitoredChats: [],   // chat ids; empty means "every chat, filtered by keyword"
  activity: [],         // recent ingestion outcomes, newest first
  counters: { seen: 0, duplicates: 0, filtered: 0, not_a_job: 0, leads: 0, pending: 0 },
};

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function note(entry) {
  state.activity.unshift({ at: new Date().toISOString(), ...entry });
  // A WhatsApp group is busy. Keeping an unbounded log in memory is a slow
  // leak in a process meant to run for days.
  if (state.activity.length > 60) state.activity.length = 60;
}

/** REQ-12.7, enforced on the object itself. */
function enforceReadOnly(client) {
  for (const method of SENDING_METHODS) {
    if (typeof client[method] === 'function') {
      client[method] = async () => {
        const err = new Error(
          `Meridian is read-only on WhatsApp (REQ-12.7). '${method}' is disabled; ` +
            'the system must never send a WhatsApp message.'
        );
        err.statusCode = 500;
        err.code = 'WHATSAPP_READ_ONLY';
        console.error(`  [whatsapp] BLOCKED an attempt to call ${method}()`);
        throw err;
      };
    }
  }
}

/** Whether a message should be looked at at all (REQ-12.3, SRS 4.12.2 step 3). */
function isMonitored(chatId) {
  if (state.monitoredChats.length === 0) return true; // all chats, keyword-filtered
  return state.monitoredChats.includes(chatId);
}

const whatsappSessionService = {
  SENDING_METHODS,

  /** REQ-12.1: start a session and produce a QR code. */
  async connect() {
    if (state.status === 'ready') {
      return { status: 'ready', message: 'WhatsApp is already connected.', me: state.me };
    }
    if (state.status === 'starting' || state.status === 'qr') {
      return {
        status: state.status,
        message: 'A session is already starting. Scan the QR code shown on the Jobs page.',
        qr: state.qrDataUrl,
      };
    }

    // Required lazily. whatsapp-web.js pulls in puppeteer, which is heavy and
    // which not every deployment of this project needs — importing it at the
    // top would cost every backend start, including ones that never touch
    // WhatsApp.
    let Client;
    let LocalAuth;
    try {
      ({ Client, LocalAuth } = require('whatsapp-web.js'));
    } catch (err) {
      throw httpError(
        'whatsapp-web.js is not installed. Run: cd Backend && npm install whatsapp-web.js qrcode',
        503,
        'WHATSAPP_NOT_INSTALLED'
      );
    }

    state.status = 'starting';
    state.lastError = null;
    state.qrDataUrl = null;

    const client = new Client({
      authStrategy: new LocalAuth({ dataPath: SESSION_DIR }),
      puppeteer: {
        headless: true,
        // Required in most container and server environments; without them
        // Chrome exits immediately with a sandbox error that reads like a
        // library bug.
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
        ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
      },
    });

    client.on('qr', async (qr) => {
      try {
        state.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 1 });
        state.qrGeneratedAt = new Date().toISOString();
        state.status = 'qr';
        note({ event: 'qr', message: 'QR code ready — scan it with your phone.' });
        console.log('  [whatsapp] QR code generated. Scan it from the Jobs page.');
      } catch (err) {
        state.lastError = `Could not render the QR code: ${err.message}`;
      }
    });

    client.on('authenticated', () => {
      state.status = 'authenticated';
      state.qrDataUrl = null;
      note({ event: 'authenticated', message: 'Phone accepted the session.' });
    });

    client.on('ready', async () => {
      enforceReadOnly(client); // REQ-12.7, before any event can fire
      state.status = 'ready';
      state.readyAt = new Date().toISOString();
      state.qrDataUrl = null;
      try {
        state.me = {
          pushname: client.info?.pushname || null,
          number: client.info?.wid?.user ? `***${String(client.info.wid.user).slice(-4)}` : null,
        };
      } catch {
        state.me = null;
      }
      note({ event: 'ready', message: 'Session connected and watching for job posts.' });
      console.log('  [whatsapp] session ready (read-only).');
    });

    // REQ-12.8: an auth failure deletes the stored session and forces a new scan.
    client.on('auth_failure', async (msg) => {
      state.status = 'auth_failed';
      state.lastError = `WhatsApp authentication failed: ${msg}`;
      note({ event: 'auth_failure', message: state.lastError });
      await this.destroySession({ wipe: true }).catch(() => {});
    });

    client.on('disconnected', async (reason) => {
      state.status = 'disconnected';
      state.lastError = `WhatsApp disconnected: ${reason}`;
      note({ event: 'disconnected', message: state.lastError });
      await this.destroySession({ wipe: true }).catch(() => {});
    });

    client.on('message', async (message) => {
      await this.handleIncoming(message).catch((err) => {
        // An unhandled rejection in this handler takes the session down and
        // costs the user another QR scan, so nothing is allowed to escape.
        console.error(`  [whatsapp] message handler error: ${err.message}`);
      });
    });

    state.client = client;

    client.initialize().catch(async (err) => {
      state.status = 'disconnected';
      state.lastError =
        `Could not start the WhatsApp session: ${err.message}. ` +
        'This usually means Chrome or Chromium is missing — install it, or set CHROME_PATH in Backend/.env.';
      note({ event: 'error', message: state.lastError });
      console.error(`  [whatsapp] ${state.lastError}`);
    });

    return {
      status: state.status,
      message: 'Starting the WhatsApp session. The QR code will appear shortly.',
    };
  },

  /** One incoming message: filter by chat, then hand to the pipeline. */
  async handleIncoming(message) {
    state.counters.seen += 1;

    const chatId = message.from || '';

    if (!isMonitored(chatId)) {
      state.counters.filtered += 1;
      return;
    }

    // Direct chats are not what this feature is for. SRS 4.12.1 says it
    // "watches selected groups and channels", and reading someone's private
    // one-to-one messages is a far bigger intrusion than reading a group
    // everybody in it can already see.
    const isGroupOrChannel =
      chatId.endsWith('@g.us') || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast');
    if (!isGroupOrChannel) {
      state.counters.filtered += 1;
      return;
    }

    let channelName = null;
    try {
      const chat = await message.getChat();
      channelName = chat?.name || null;
    } catch {
      channelName = null;
    }

    const result = await leadIngestService.ingestMessage({
      text: message.body || '',
      sourceChannel: chatId,
      sourceChannelName: channelName,
      receivedAt: message.timestamp ? new Date(message.timestamp * 1000) : new Date(),
    });

    if (result.outcome === 'duplicate') state.counters.duplicates += 1;
    else if (result.outcome === 'filtered') state.counters.filtered += 1;
    else if (result.outcome === 'not_a_job') state.counters.not_a_job += 1;
    else if (result.outcome === 'pending') state.counters.pending += 1;
    else if (result.outcome === 'lead') state.counters.leads += 1;

    if (result.outcome === 'lead' || result.outcome === 'pending') {
      note({
        event: result.outcome,
        channel: channelName || chatId,
        message:
          result.outcome === 'lead'
            ? `Lead: ${result.lead?.title || '(untitled)'}`
            : `Could not extract yet: ${result.reason}`,
      });
    }
  },

  /** REQ-12.2: connection status. */
  getStatus() {
    return {
      status: state.status,
      connected: state.status === 'ready',
      qr: state.status === 'qr' ? state.qrDataUrl : null,
      qr_generated_at: state.qrGeneratedAt,
      ready_at: state.readyAt,
      me: state.me,
      last_error: state.lastError,
      monitored_chats: state.monitoredChats,
      monitoring_all: state.monitoredChats.length === 0,
      counters: { ...state.counters },
      activity: state.activity.slice(0, 20),
      read_only: true,
      library_installed: (() => {
        try {
          require.resolve('whatsapp-web.js');
          return true;
        } catch {
          return false;
        }
      })(),
    };
  },

  /** REQ-12.3: list visible groups and channels, marking monitored ones. */
  async listChats() {
    if (state.status !== 'ready' || !state.client) {
      throw httpError(
        'WhatsApp is not connected. Connect it and scan the QR code first.',
        409,
        'WHATSAPP_NOT_CONNECTED'
      );
    }

    const chats = await state.client.getChats();

    return chats
      .filter((c) => c.isGroup || String(c.id?._serialized || '').endsWith('@newsletter'))
      .map((c) => {
        const id = c.id?._serialized || '';
        return {
          id,
          name: c.name || '(unnamed)',
          is_group: Boolean(c.isGroup),
          participants: c.participants ? c.participants.length : null,
          unread: c.unreadCount || 0,
          monitored: isMonitored(id),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  /** REQ-12.3: choose which chats are watched. Empty means all, keyword-filtered. */
  setMonitoredChats(chatIds) {
    if (!Array.isArray(chatIds)) {
      throw httpError('monitored_chats must be an array of chat ids.', 400);
    }
    state.monitoredChats = chatIds.map((c) => String(c)).filter(Boolean).slice(0, 200);
    note({
      event: 'monitoring',
      message:
        state.monitoredChats.length === 0
          ? 'Watching all groups and channels, filtered by job keywords.'
          : `Watching ${state.monitoredChats.length} selected chat(s).`,
    });
    return { monitored_chats: state.monitoredChats, monitoring_all: state.monitoredChats.length === 0 };
  },

  /**
   * REQ-12.2 and REQ-12.8: close the session.
   *
   * `wipe` deletes the stored credentials, which is what forces a new QR scan.
   * Done on an explicit disconnect and on an auth failure — in both cases the
   * old session is either unwanted or unusable, and leaving it behind means
   * the next connect silently retries a dead login.
   */
  async destroySession({ wipe = false } = {}) {
    const client = state.client;
    state.client = null;
    state.status = 'disconnected';
    state.qrDataUrl = null;
    state.readyAt = null;
    state.me = null;

    if (client) {
      try {
        await client.destroy();
      } catch {
        // A browser that has already crashed cannot be closed politely; the
        // session is gone either way, which is the outcome being asked for.
      }
    }

    if (wipe) {
      try {
        if (fs.existsSync(SESSION_DIR)) {
          fs.rmSync(SESSION_DIR, { recursive: true, force: true });
          note({ event: 'wiped', message: 'Stored session data removed. A new QR scan is required.' });
        }
      } catch (err) {
        console.error(`  [whatsapp] could not remove session data: ${err.message}`);
      }
    }

    return { status: 'disconnected', wiped: wipe };
  },

  async disconnect() {
    if (state.status === 'disconnected') {
      throw httpError('WhatsApp is not connected.', 409, 'WHATSAPP_NOT_CONNECTED');
    }
    return this.destroySession({ wipe: true });
  },

  /** Test seam: drive handleIncoming without a browser. */
  _state: state,
  _enforceReadOnly: enforceReadOnly,
  _isMonitored: isMonitored,
  _reset() {
    state.client = null;
    state.status = 'disconnected';
    state.qrDataUrl = null;
    state.lastError = null;
    state.readyAt = null;
    state.me = null;
    state.monitoredChats = [];
    state.activity = [];
    state.counters = { seen: 0, duplicates: 0, filtered: 0, not_a_job: 0, leads: 0, pending: 0 };
  },
};

module.exports = whatsappSessionService;
