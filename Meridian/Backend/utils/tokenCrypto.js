const crypto = require('crypto');

/**
 * AES-256-GCM encryption for OAuth tokens at rest (REQ-10.3).
 *
 * SRS 5.3 and the proposal both require Gmail access and refresh tokens to be
 * encrypted before they are saved. This module is the only place that holds
 * the key, and `gmail_tokens` only ever receives what comes out of here.
 *
 *
 * WHY GCM, AND THE ONE RULE THAT MATTERS
 *
 * GCM gives confidentiality AND authentication: decryption fails loudly if the
 * ciphertext was altered, rather than returning plausible-looking garbage. For
 * a credential that is handed straight to Google, that distinction is the
 * whole point — a silently corrupted token becomes a confusing 401 much later,
 * while a failed auth tag is an immediate, specific error.
 *
 * The rule: a (key, IV) pair must NEVER encrypt two different plaintexts.
 * GCM is counter mode underneath, so the keystream depends only on that pair.
 * Reuse it and XOR-ing the two ciphertexts cancels the keystream, exposing the
 * XOR of the plaintexts. Worse, reuse leaks the authentication subkey H, which
 * lets an attacker forge valid tags — the "forbidden attack" on GCM. At that
 * point someone who can write to the database can substitute a token of their
 * own and have us treat it as authentic.
 *
 * So every call to encrypt() generates a fresh 96-bit IV, and the access and
 * refresh tokens are stored with separate IVs (migration 012 adds the columns
 * the SRS schema was missing).
 *
 * 96 bits is the IV size GCM is specified for; other lengths go through an
 * extra hashing step and buy nothing.
 */

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96 bits — the size GCM is defined for
const KEY_BYTES = 32; // AES-256

let cachedKey = null;

/**
 * Read and validate the key.
 *
 * Deliberately strict and deliberately loud. A short or malformed key is a
 * configuration mistake that must stop the feature, not silently degrade it:
 * a 16-byte key would quietly give AES-128, and a key that changes between
 * restarts makes every stored token permanently undecryptable.
 */
function getKey() {
  if (cachedKey) return cachedKey;

  const raw = (process.env.TOKEN_ENCRYPTION_KEY || '').trim();

  if (!raw) {
    const err = new Error(
      'TOKEN_ENCRYPTION_KEY is not set in Backend/.env, so Gmail tokens cannot be encrypted. ' +
        'Generate one with:  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
    );
    err.statusCode = 500;
    throw err;
  }

  let key;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, 'hex');
  } else if (/^[A-Za-z0-9+/]{43}=$/.test(raw)) {
    // Accept base64 too — people generate keys both ways and a rejected
    // perfectly-good key is a frustrating way to lose an evening.
    key = Buffer.from(raw, 'base64');
  } else {
    const err = new Error(
      `TOKEN_ENCRYPTION_KEY must be 32 bytes as 64 hex characters (got ${raw.length} characters). ` +
        'Generate one with:  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
    );
    err.statusCode = 500;
    throw err;
  }

  if (key.length !== KEY_BYTES) {
    const err = new Error(
      `TOKEN_ENCRYPTION_KEY decoded to ${key.length} bytes; AES-256 needs exactly ${KEY_BYTES}.`
    );
    err.statusCode = 500;
    throw err;
  }

  cachedKey = key;
  return cachedKey;
}

/**
 * Encrypt one value.
 *
 * Returns { ciphertext, iv, authTag } as hex strings, each going to its own
 * column. Call this once per value — never reuse a returned iv for a second
 * encryption.
 */
function encrypt(plaintext) {
  if (typeof plaintext !== 'string' || plaintext === '') {
    throw new Error('encrypt() needs a non-empty string.');
  }

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  return {
    ciphertext: ciphertext.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
  };
}

/**
 * Decrypt one value.
 *
 * Throws if the ciphertext, IV or tag has been altered, or if the key has
 * changed since it was written — all of which should be treated as "the user
 * must reconnect Gmail", not as a transient error to retry.
 */
function decrypt({ ciphertext, iv, authTag }) {
  if (!ciphertext || !iv || !authTag) {
    throw new Error('decrypt() needs ciphertext, iv and authTag.');
  }

  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), Buffer.from(iv, 'hex'));
  decipher.setAuthTag(Buffer.from(authTag, 'hex'));

  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'hex')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    // node throws "Unsupported state or unable to authenticate data" here,
    // which tells the user nothing. Say what it actually means.
    const err = new Error(
      'Stored Gmail token failed its integrity check. It was either altered in the database, ' +
        'or TOKEN_ENCRYPTION_KEY has changed since it was saved. Reconnect Gmail to store a fresh token.'
    );
    err.statusCode = 400;
    err.code = 'TOKEN_DECRYPT_FAILED';
    throw err;
  }
}

/**
 * Whether a usable key is configured.
 *
 * Lets the Emails page say "Gmail is not configured on this server" up front
 * instead of failing halfway through an OAuth round trip.
 */
function isConfigured() {
  try {
    getKey();
    return true;
  } catch {
    return false;
  }
}

/** Test seam: forget the cached key after changing the environment. */
function _resetKeyCache() {
  cachedKey = null;
}

module.exports = { encrypt, decrypt, isConfigured, _resetKeyCache, IV_BYTES, KEY_BYTES };
