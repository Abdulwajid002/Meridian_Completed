const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

/**
 * Resume upload handling.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. Filenames are now unguessable. They were
 *      resume_<userId>_<timestamp>_<originalName>
 *    which is trivially enumerable — and combined with the old public
 *    /uploads static mount, that meant anyone could walk other users' CVs.
 *    The user id is no longer in the name either, so a leaked filename
 *    reveals nothing about who owns it.
 *
 * 2. The file type is checked against its magic bytes, not just its
 *    extension. The old fileFilter looked at path.extname only, so
 *    malware.exe renamed to malware.pdf sailed through.
 *
 * 3. A single hard-coded 5 MB limit and one file per request, per REQ-4.1.
 */

const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

const ALLOWED = {
  '.pdf': ['application/pdf', 'application/x-pdf'],
  '.doc': ['application/msword', 'application/vnd.ms-word'],
  '.docx': [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/zip', // some clients report .docx as a generic zip
    'application/x-zip-compressed',
  ],
};

// Types that mean "I don't know what this is". Browsers, curl and mobile
// clients all send these for perfectly valid files, so they must not be
// treated as a mismatch — verifyMagicBytes is the real authority on type.
const UNKNOWN_TYPES = ['', 'application/octet-stream', 'binary/octet-stream'];

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    // 16 random bytes: unguessable, and carries no user id or original name.
    const token = crypto.randomBytes(16).toString('hex');
    cb(null, `resume_${Date.now()}_${token}${ext}`);
  },
});

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();

  if (!Object.prototype.hasOwnProperty.call(ALLOWED, ext)) {
    const err = new Error('Only PDF, DOC and DOCX files are allowed (up to 5 MB).');
    err.statusCode = 400;
    return cb(err, false);
  }

  // multer gives us the browser-declared MIME type here. It is spoofable AND
  // unreliable — plenty of clients send application/octet-stream for a valid
  // PDF — so this rejects only a type that positively contradicts the
  // extension, and lets anything unknown through to the magic-byte check.
  const declared = (file.mimetype || '').toLowerCase();
  const isUnknown = UNKNOWN_TYPES.includes(declared);

  if (!isUnknown && !ALLOWED[ext].includes(declared)) {
    const err = new Error(
      `File extension ${ext} does not match its content type (${file.mimetype}).`
    );
    err.statusCode = 400;
    return cb(err, false);
  }

  return cb(null, true);
};

const upload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB, per REQ-4.1
    files: 1,
    fields: 10,
  },
  fileFilter,
});

/**
 * Reads the first bytes of the saved file and confirms they match the claimed
 * type. Runs after multer, because the bytes do not exist until then.
 *
 *   PDF   %PDF            25 50 44 46
 *   DOCX  PK zip header   50 4B 03 04
 *   DOC   OLE2 header     D0 CF 11 E0 A1 B1 1A E1
 */
function verifyMagicBytes(req, res, next) {
  if (!req.file) return next();

  const ext = path.extname(req.file.filename).toLowerCase();
  let fd;

  try {
    fd = fs.openSync(req.file.path, 'r');
    const buf = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);
    fd = undefined;

    let ok = false;
    if (bytesRead >= 4) {
      if (ext === '.pdf') {
        ok = buf.slice(0, 4).toString('latin1') === '%PDF';
      } else if (ext === '.docx') {
        ok = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
      } else if (ext === '.doc') {
        // Word 97-2003 is an OLE2 compound file; a .doc saved as newer XML
        // may also present as a zip.
        ok =
          (bytesRead >= 8 &&
            buf[0] === 0xd0 &&
            buf[1] === 0xcf &&
            buf[2] === 0x11 &&
            buf[3] === 0xe0) ||
          (buf[0] === 0x50 && buf[1] === 0x4b);
      }
    }

    if (!ok) {
      // Do not keep a file we have rejected.
      fs.unlinkSync(req.file.path);
      const err = new Error(
        'That file is not a valid PDF, DOC or DOCX. Renaming a file does not change its format — please upload the real document.'
      );
      err.statusCode = 400;
      return next(err);
    }

    return next();
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    } catch {
      /* best effort */
    }
    const wrapped = new Error('Could not read the uploaded file. Please try again.');
    wrapped.statusCode = 400;
    return next(wrapped);
  }
}

/**
 * Translates multer's own errors into clean 400s. Without this, exceeding the
 * size limit surfaces as an unhandled LIMIT_FILE_SIZE and a 500.
 */
function handleUploadErrors(err, req, res, next) {
  if (err instanceof multer.MulterError) {
    const messages = {
      LIMIT_FILE_SIZE: 'That file is larger than 5 MB. Please upload a smaller resume.',
      LIMIT_FILE_COUNT: 'Please upload one resume at a time.',
      LIMIT_UNEXPECTED_FILE: 'Unexpected file field. The form field must be named "resume".',
    };
    const e = new Error(messages[err.code] || `Upload failed: ${err.message}`);
    e.statusCode = 400;
    return next(e);
  }
  return next(err);
}

module.exports = upload;
module.exports.verifyMagicBytes = verifyMagicBytes;
module.exports.handleUploadErrors = handleUploadErrors;
module.exports.uploadDir = uploadDir;
