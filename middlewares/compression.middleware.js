/**
 * ===========================================
 * AF-Komik V2 - Zero-Dependency Gzip Compression Middleware
 * ===========================================
 *
 * Uses Node.js built-in zlib to compress text/JSON/HTML/SVG responses >= 1KB
 * while keeping memory bounded (2 MB max buffer before passthrough).
 */

const zlib = require('zlib');

const MIN_COMPRESS_BYTES = 1024;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MB

const EXACT_COMPRESSIBLE_TYPES = new Set([
  'application/json',
  'application/javascript',
  'application/x-javascript',
  'application/xml',
  'application/xhtml+xml',
  'image/svg+xml'
]);

/**
 * Determine whether a Content-Type header represents a compressible payload.
 *
 * @param {string|string[]|undefined} contentType
 * @returns {boolean}
 */
const isCompressibleType = (contentType) => {
  if (!contentType) return false;
  const raw = Array.isArray(contentType) ? contentType[0] : String(contentType);
  const mime = raw.split(';')[0].trim().toLowerCase();
  if (!mime) return false;
  if (mime.startsWith('text/')) return true;
  return EXACT_COMPRESSIBLE_TYPES.has(mime);
};

const appendVaryAcceptEncoding = (res) => {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', 'Accept-Encoding');
    return;
  }
  const value = Array.isArray(existing) ? existing.join(', ') : String(existing);
  const parts = value.split(',').map(p => p.trim().toLowerCase());
  if (!parts.includes('accept-encoding')) {
    res.setHeader('Vary', `${value}, Accept-Encoding`);
  }
};

const toBuffer = (chunk, encoding) => {
  if (Buffer.isBuffer(chunk)) return chunk;
  return Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8');
};

/**
 * Express middleware that gzips eligible responses >= 1KB.
 */
const compressionMiddleware = (req, res, next) => {
  if (req.method === 'HEAD') {
    return next();
  }

  const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!acceptEncoding.includes('gzip')) {
    return next();
  }

  const origWrite = res.write;
  const origEnd = res.end;

  let chunks = [];
  let totalBytes = 0;
  let passthrough = false;

  const shouldSkip = () => {
    if (res.getHeader('Content-Encoding')) return true;
    const cacheControl = String(res.getHeader('Cache-Control') || '');
    if (/no-transform/i.test(cacheControl)) return true;
    if (res.statusCode === 204 || res.statusCode === 304) return true;
    if (!isCompressibleType(res.getHeader('Content-Type'))) return true;
    return false;
  };

  const flushBuffered = () => {
    if (chunks.length === 0) return;
    for (const buf of chunks) {
      origWrite.call(res, buf);
    }
    chunks = [];
  };

  res.write = function (chunk, encoding, callback) {
    if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }

    if (passthrough) {
      return origWrite.call(this, chunk, encoding, callback);
    }

    if (res.headersSent || shouldSkip()) {
      passthrough = true;
      flushBuffered();
      return origWrite.call(this, chunk, encoding, callback);
    }

    if (chunk !== undefined && chunk !== null) {
      const buf = toBuffer(chunk, encoding);
      if (totalBytes + buf.length > MAX_BUFFER_BYTES) {
        passthrough = true;
        flushBuffered();
        return origWrite.call(this, buf, callback);
      }
      chunks.push(buf);
      totalBytes += buf.length;
    }

    if (typeof callback === 'function') {
      callback();
    }
    return true;
  };

  res.end = function (chunk, encoding, callback) {
    if (typeof chunk === 'function') {
      callback = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      callback = encoding;
      encoding = undefined;
    }

    if (passthrough) {
      return origEnd.call(this, chunk, encoding, callback);
    }

    if (chunk !== undefined && chunk !== null) {
      const buf = toBuffer(chunk, encoding);
      if (totalBytes + buf.length > MAX_BUFFER_BYTES) {
        passthrough = true;
        flushBuffered();
        return origEnd.call(this, buf, callback);
      }
      chunks.push(buf);
      totalBytes += buf.length;
    }

    if (res.headersSent || shouldSkip() || totalBytes < MIN_COMPRESS_BYTES) {
      passthrough = true;
      if (chunks.length > 0) {
        const combined = Buffer.concat(chunks);
        chunks = [];
        return origEnd.call(this, combined, callback);
      }
      return origEnd.call(this, callback);
    }

    const combined = Buffer.concat(chunks);
    chunks = [];

    zlib.gzip(combined, (err, compressed) => {
      if (err || res.headersSent) {
        return origEnd.call(res, combined, callback);
      }
      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', 'gzip');
      appendVaryAcceptEncoding(res);
      res.setHeader('Content-Length', compressed.length);
      return origEnd.call(res, compressed, callback);
    });
  };

  return next();
};

module.exports = {
  compressionMiddleware,
  isCompressibleType
};
