// ==UserScript==
// @name         All-In-One Steam Showcase Uploader
// @namespace    https://steamcommunity.com/
// @version      0.9.2
// @description  Batch upload images/GIFs as Steam showcase items (Artwork / Screenshot / Workshop / Guide). Uses Steam Chat client channel. Supports title, description, visibility, guide icon; auto-converts WebP/HEIC/AVIF/BMP.
// @icon         https://raw.githubusercontent.com/adrnya/all-in-one-steam-showcase-uploader/main/logo.png
// @author       adrnya
// @match        https://steamcommunity.com/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @connect      steamcommunity.com
// @connect      raw.githubusercontent.com
// @connect      blob.core.windows.net
// @connect      amazonaws.com
// @connect      storage.googleapis.com
// @connect      aliyuncs.com
// @require      https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js
// @updateURL    https://raw.githubusercontent.com/adrnya/all-in-one-steam-showcase-uploader/main/all-in-one-steam-showcase-uploader.user.js
// @downloadURL  https://raw.githubusercontent.com/adrnya/all-in-one-steam-showcase-uploader/main/all-in-one-steam-showcase-uploader.user.js
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ======SSU-PURE-BEGIN======
  const MAX_BYTES = 5 * 1024 * 1024;
  const STORAGE_TIMEOUT_BASE = 30000;
  const HEIC_LIB_TIMEOUT = 20000;

  const TARGETS = {
    workshop: { label: 'Workshop', cloud: 767, consumer: 480, fileType: 0, slots: 5, kind: 'publish' },
    screenshot: { label: 'Screenshot', cloud: 760, consumer: 760, fileType: 5, slots: 1, kind: 'screenshot' },
    artwork: { label: 'Artwork', cloud: 767, consumer: 767, fileType: 3, slots: 1, kind: 'artwork' },
    guide: { label: 'Guide', cloud: 767, consumer: 760, fileType: 9, slots: 1, kind: 'guide' },
  };

  const MODE_ORDER = ['artwork', 'screenshot', 'workshop', 'guide'];

  const VISIBILITY_ENUM = { public: 0, friends: 1, private: 2 };
  const SCREENSHOT_PERMS = { public: 8, friends: 4, private: 2 };

  const BLANK_TITLE = ' \n' + '\t'.repeat(126);

  function titleFor(mode, index, fileName, customText) {
    const trimmed = String(customText || '').trim().slice(0, 64);
    if (trimmed) return trimmed;
    if (mode === 'filename') {
      const base = String(fileName || '').replace(/\.[^.]+$/, '').trim().slice(0, 64);
      return base || BLANK_TITLE;
    }
    return BLANK_TITLE;
  }

  function imageKind(bytes) {
    if (!bytes || bytes.length < 8) return '';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'gif';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp';
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp';
    if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'avis') return 'avifs';
      if (brand === 'avif') return 'avif';
      if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'heic';
    }
    return '';
  }

  function needsConversion(kind) {
    return ['webp', 'avif', 'bmp', 'heic'].includes(kind);
  }

  const FULL_HEIGHT_DIMS = { w: 1000, h: 1 };

  function webpAnimated(bytes) {
    if (!bytes || bytes.length < 20) return false;
    let pos = 12;
    for (let i = 0; i < 64 && pos + 8 <= bytes.length; i++) {
      const tag = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      if (tag === 'ANIM' || tag === 'ANMF') return true;
      const size = bytes[pos + 4] | (bytes[pos + 5] << 8) | (bytes[pos + 6] << 16) | (bytes[pos + 7] << 24);
      pos += 8 + size + (size & 1);
    }
    return false;
  }

  function webpAlpha(bytes) {
    if (!bytes || bytes.length < 25) return false;
    const tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (tag === 'VP8X') return ((bytes[20] | (bytes[21] << 8)) & 0x10) !== 0;
    if (tag === 'VP8L') return (bytes[24] & 0x10) !== 0;
    return false;
  }

  function patchGifTail(bytes) {
    if (!bytes || !bytes.length) return bytes;
    if (bytes[bytes.length - 1] !== 0x3b) return bytes;
    const out = bytes.slice();
    out[out.length - 1] = 0x21;
    return out;
  }

  const IEND_CANONICAL = new Uint8Array([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
  ]);

  const IEND_PATCHED = new Uint8Array([
    0x00, 0x00, 0x00, 0x01, 0x49, 0x45, 0x4e, 0x44, 0x00, 0xd1, 0x1a, 0x4f, 0xe1
  ]);

  function isApng(bytes) {
    if (!bytes || bytes.length < 20) return false;
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
        bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a) return false;
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
      const len = view.getUint32(0, false);
      if (len > bytes.length - offset - 12) return false;
      const t0 = bytes[offset + 4];
      const t1 = bytes[offset + 5];
      const t2 = bytes[offset + 6];
      const t3 = bytes[offset + 7];
      if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4c) return true;
      if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) return false;
      if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) return false;
      offset += 12 + len;
    }
    return false;
  }

  function patchApngTail(bytes) {
    if (!bytes || bytes.length < 12) return bytes;
    const start = bytes.length - 12;
    for (let i = 0; i < 12; i++) {
      if (bytes[start + i] !== IEND_CANONICAL[i]) return bytes;
    }
    const out = new Uint8Array(bytes.length + 1);
    out.set(bytes.subarray(0, start), 0);
    out.set(IEND_PATCHED, start);
    return out;
  }

  function hex(bytes) {
    let s = '';
    for (const b of bytes) s += b.toString(16).padStart(2, '0');
    return s;
  }

  function storageProvider(host) {
    if (typeof host !== 'string' || !host || host.length > 253) return '';
    if (/^steamcloud[a-z0-9]+\.blob\.core\.windows\.net$/.test(host)) return 'azure';
    if (/^steamcloud-[a-z0-9]+(?:-[a-z0-9]+)*\.s3(?:(?:\.dualstack)?\.[a-z]{2}(?:-[a-z0-9]+)+-\d|-[a-z]{2}(?:-[a-z0-9]+)+-\d|-accelerate(?:\.dualstack)?)?\.amazonaws\.com$/.test(host)) return 's3';
    if (/^steamcloud-[a-z0-9]+(?:-[a-z0-9]+)*\.storage\.googleapis\.com$/.test(host)) return 'google';
    if (/^steamcloud-[a-z0-9]+(?:-[a-z0-9]+)*\.oss-(?:accelerate(?:-overseas)?|[a-z]{2}(?:-[a-z0-9]+)+)\.aliyuncs\.com$/.test(host) && !host.includes('-internal.')) return 'oss';
    return '';
  }

  const HEADER_COMMON = ['content-type', 'content-disposition', 'authorization'];
  const HEADER_EXTRA = {
    azure: ['x-ms-blob-content-disposition', 'x-ms-date', 'x-ms-version', 'x-ms-blob-type'],
    s3: ['x-amz-date', 'x-amz-content-sha256', 'x-amz-security-token'],
    google: ['x-goog-content-length-range'],
    oss: [],
  };

  function filterHeaders(list, provider) {
    const allowed = HEADER_COMMON.concat(HEADER_EXTRA[provider] || []);
    const out = [];
    const seen = new Set();
    for (const pair of list || []) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const name = String(pair[0] || '');
      const value = String(pair[1] || '');
      if (!name || name.length > 128) continue;
      if (!allowed.includes(name.toLowerCase())) continue;
      if (/[\r\n]/.test(value) || value.length > 8192) continue;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      out.push([name, value]);
    }
    return out;
  }

  function buildStorageRequest(host, path, https, headers, provider) {
    if (!https) throw makeError('CLOUD_REQUEST_UNSUPPORTED', 'Storage target is not HTTPS');
    if (!provider) throw makeError('CLOUD_REQUEST_UNSUPPORTED', 'Unknown cloud storage provider');
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw makeError('CLOUD_REQUEST_UNSUPPORTED', 'Invalid storage path');
    const url = new URL('https://' + host + path);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.pathname === '/') {
      throw makeError('CLOUD_REQUEST_UNSUPPORTED', 'Invalid storage URL');
    }
    return { url: url.href, headers: filterHeaders(headers, provider) };
  }

  function isRetryableStorage(code) {
    if (code === 'CLOUD_NETWORK' || code === 'CLOUD_TIMEOUT' || code === 'CLOUD_REQUEST_UNSUPPORTED') return true;
    return /^CLOUD_HTTP_(403|408|429|5\d\d)$/.test(String(code || ''));
  }

  function transferDeadline(size) {
    return Math.min(180000, Math.max(45000, STORAGE_TIMEOUT_BASE + Math.ceil(size / 32768) * 1000));
  }

  function makeError(code, message) {
    const error = new Error(message || code);
    error.code = code;
    return error;
  }

  function randomSequenceBase() {
    return crypto.getRandomValues(new BigUint64Array(1))[0] & 0x7fffffffffffffffn;
  }

  function makeNotSent(code, message) {
    const error = makeError(code, message);
    error.notSent = true;
    return error;
  }

  function isNotSentRetryable(error) {
    return !!(error && error.notSent && (error.code === 'CM_SEND_FAILED' || error.code === 'CM_DISCONNECTED'));
  }

  function withTimeout(promise, ms, code, message) {
    return Promise.race([
      promise,
      new Promise((resolve, reject) => setTimeout(() => reject(makeError(code, message)), ms)),
    ]);
  }

  function friendlyError(error) {
    const code = error && error.code ? String(error.code) : '';
    const map = {
      CLOUD_REQUEST_UNSUPPORTED: 'Unexpected cloud storage response from Steam. Please try again.',
      CLOUD_NETWORK: 'Network error while uploading to Steam Cloud. Please try again.',
      CLOUD_TIMEOUT: 'Upload to Steam Cloud timed out. Please try again.',
      CM_TIMEOUT: 'Steam did not respond in time. Please try again.',
      CM_DISCONNECTED: 'Connection to Steam was lost. Please try again.',
      CM_SEND_FAILED: 'Failed to send data to Steam. Please try again.',
      CM_MISSING: 'Steam Chat is not ready. Please wait a moment and try again.',
      STEAM_LOGIN: 'Please sign in to Steam Chat first.',
      ACCOUNT_CHANGED: 'Steam account changed during upload. Cancelled.',
      HEIC_LIB: 'HEIC decoder failed to load.',
      HEIC_TIMEOUT: 'HEIC decoding timed out. Convert to JPG/PNG first.',
      TOO_BIG: 'File is larger than 5 MB.',
      BAD_FILE: 'Unsupported file format.',
      DECODE: 'Could not decode this image.',
      ENCODE: 'Could not encode this image.',
    };
    if (map[code]) return map[code];
    if (code.startsWith('CLOUD_BEGIN_')) return 'Steam Cloud rejected the file. Please try again.';
    if (code.startsWith('CLOUD_COMMIT_')) return 'Steam Cloud did not confirm the upload. Please try again.';
    if (code.startsWith('PUBLISH_')) return 'Steam did not accept the item for publishing. Please try again.';
    return (error && error.message) ? error.message : 'Upload failed. Please try again.';
  }

  function encodeVarint(value) {
    let n = BigInt(value);
    if (n < 0n || n > 0xffffffffffffffffn) throw new Error('varint out of range');
    const out = [];
    do {
      let byte = Number(n & 127n);
      n >>= 7n;
      out.push(byte | (n ? 128 : 0));
    } while (n);
    return Uint8Array.from(out);
  }

  function concatBytes(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  function encodeField(id, wire, value) {
    const tag = encodeVarint(id * 8 + wire);
    if (wire === 0) return concatBytes([tag, encodeVarint(value)]);
    if (wire === 1) {
      const fixed = new Uint8Array(8);
      new DataView(fixed.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(value)), true);
      return concatBytes([tag, fixed]);
    }
    if (wire === 5) {
      const fixed = new Uint8Array(4);
      new DataView(fixed.buffer).setUint32(0, Number(value), true);
      return concatBytes([tag, fixed]);
    }
    if (wire === 2) {
      const raw = typeof value === 'string' ? new TextEncoder().encode(value) : value;
      return concatBytes([tag, encodeVarint(raw.length), raw]);
    }
    throw new Error('Unsupported wire type ' + wire);
  }

  function encodeFields(fields) {
    return concatBytes(fields.map((f) => encodeField(f[0], f[1], f[2])));
  }

  function decodeFields(bytes) {
    const out = {};
    let offset = 0;
    const readVarint = () => {
      let n = 0n;
      for (let shift = 0n; shift < 70n; shift += 7n) {
        if (offset >= bytes.length) throw new Error('protobuf truncated');
        const b = bytes[offset++];
        n |= BigInt(b & 127) << shift;
        if (!(b & 128)) return n;
      }
      throw new Error('protobuf varint too long');
    };
    while (offset < bytes.length) {
      const tag = Number(readVarint());
      const id = tag >>> 3;
      const wire = tag & 7;
      if (!id) throw new Error('invalid protobuf tag');
      let value;
      if (wire === 0) value = readVarint();
      else if (wire === 1 || wire === 5) {
        const len = wire === 1 ? 8 : 4;
        if (offset + len > bytes.length) throw new Error('protobuf fixed field truncated');
        const view = new DataView(bytes.buffer, bytes.byteOffset + offset, len);
        value = wire === 1 ? view.getBigUint64(0, true) : BigInt(view.getUint32(0, true));
        offset += len;
      } else if (wire === 2) {
        const len = Number(readVarint());
        if (len < 0 || len > bytes.length - offset) throw new Error('protobuf bytes truncated');
        value = bytes.slice(offset, offset + len);
        offset += len;
      } else throw new Error('Unsupported wire type ' + wire);
      if (!out[id]) out[id] = [];
      out[id].push(value);
    }
    return out;
  }

  function fieldText(fields, id) {
    const node = fields && fields[id] && fields[id][0];
    return node ? new TextDecoder().decode(node) : '';
  }

  function fieldNumber(fields, id) {
    const node = fields && fields[id] && fields[id][0];
    return node === undefined ? 0 : Number(node);
  }

  function fieldId(fields, id) {
    const node = fields && fields[id] && fields[id][0];
    return node === undefined ? '' : node.toString();
  }

  function frameMessage(emsg, header, body) {
    const prefix = new Uint8Array(8);
    const view = new DataView(prefix.buffer);
    view.setUint32(0, (emsg | 0x80000000) >>> 0, true);
    view.setUint32(4, header.length, true);
    return concatBytes([prefix, header, body]);
  }

  function parseFrame(bytes) {
    if (!bytes || bytes.length < 8) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const emsg = view.getUint32(0, true) & 0x7fffffff;
    const headerLength = view.getUint32(4, true);
    if (headerLength > bytes.length - 8) return null;
    return {
      emsg,
      header: bytes.slice(8, 8 + headerLength),
      body: bytes.slice(8 + headerLength),
    };
  }

  function isValidPublishedId(id) {
    return /^[1-9]\d{4,19}$/.test(String(id || ''));
  }
  // ======SSU-PURE-END======

  const PANEL_ID = 'ssu-panel-root';
  const STATE_KEY = 'ssu.prefs.v1';
  const POS_KEY = 'ssu.panel.pos.v1';
  const LOGO_URL = 'https://raw.githubusercontent.com/adrnya/all-in-one-steam-showcase-uploader/main/logo.png';
  const IS_CHAT = /^\/chat(\/|$)/.test(location.pathname);
  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const modeDefs = MODE_ORDER.map((key) => ({ key, ...TARGETS[key] }));

  function cm() {
    const app = win.g_FriendsUIApp;
    return app && app.m_CMInterface ? app.m_CMInterface : null;
  }

  function openTab(url) {
    try {
      GM_openInTab(url, { active: true, insert: true });
    } catch (error) {
      window.open(url, '_blank', 'noopener');
    }
  }

  function accountId() {
    const client = cm();
    try {
      if (!client || !client.BIsConnected() || !client.m_bLoggedOn) return '';
      return client.m_steamid.ConvertTo64BitString();
    } catch (error) {
      return '';
    }
  }

  function waitAccount(timeoutMs) {
    return new Promise((resolve) => {
      const until = Date.now() + timeoutMs;
      const tick = () => {
        const id = accountId();
        if (id) return resolve(id);
        if (Date.now() > until) return resolve('');
        setTimeout(tick, 600);
      };
      tick();
    });
  }

  function connectCM(expectedId) {
    const client = cm();
    if (!client || !client.m_Socket) throw makeError('CM_MISSING', 'Steam Chat is not ready');
    if (!client.BIsConnected() || !client.m_bLoggedOn) throw makeError('STEAM_LOGIN', 'Not logged in to Steam Chat');
    if (client.m_steamid.ConvertTo64BitString() !== expectedId) throw makeError('ACCOUNT_CHANGED', 'Account changed');
    const socket = client.m_Socket;
    const pending = new Map();
    let sequence = randomSequenceBase();
    let disposed = false;

    const receive = async (bytes, depth) => {
      if (depth > 6 || !bytes || bytes.length < 8) return;
      const frame = parseFrame(bytes);
      if (!frame) return;
      if (frame.emsg === 1) {
        const multi = decodeFields(frame.body);
        let inner = multi[2] && multi[2][0];
        if (!inner) return;
        if (multi[1] && multi[1][0] > 0n) {
          const stream = new Blob([inner]).stream().pipeThrough(new DecompressionStream('gzip'));
          inner = new Uint8Array(await new Response(stream).arrayBuffer());
        }
        let offset = 0;
        while (offset + 4 <= inner.length) {
          const len = new DataView(inner.buffer, inner.byteOffset + offset, 4).getUint32(0, true);
          offset += 4;
          if (!len || offset + len > inner.length) return;
          await receive(inner.slice(offset, offset + len), depth + 1);
          offset += len;
        }
        return;
      }
      const header = decodeFields(frame.header);
      const job = fieldId(header, 11);
      const waiter = pending.get(job);
      if (!waiter) return;
      pending.delete(job);
      clearTimeout(waiter.timer);
      try {
        waiter.resolve({
          emsg: frame.emsg,
          eresult: fieldNumber(header, 13),
          body: decodeFields(frame.body),
        });
      } catch (error) {
        waiter.reject(makeError('CM_RESPONSE_INVALID', 'Failed to parse Steam response'));
      }
    };

    const onMessage = (event) => {
      Promise.resolve(event.data instanceof Blob ? event.data.arrayBuffer() : event.data)
        .then((buffer) => receive(new Uint8Array(buffer), 0))
        .catch(() => {});
    };
    const onClose = () => {
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(makeError('CM_DISCONNECTED', 'Steam connection closed'));
      }
      pending.clear();
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);

    const send = (emsg, fields, method, timeoutMs) => new Promise((resolve, reject) => {
      if (disposed || socket.readyState !== 1) return reject(makeNotSent('CM_DISCONNECTED', 'Steam connection closed'));
      if (accountId() !== expectedId) return reject(makeNotSent('ACCOUNT_CHANGED', 'Account changed'));
      const job = (++sequence).toString();
      const headerFields = [
        [1, 1, expectedId],
        [2, 0, BigInt.asUintN(64, BigInt(client.m_Session && client.m_Session.m_nSessionID || 0))],
        [10, 1, job],
      ];
      if (method) headerFields.push([12, 2, method]);
      const payload = frameMessage(emsg, encodeFields(headerFields), encodeFields(fields));
      const timeout = timeoutMs || (emsg === 7311 || emsg === 7301 ? 45000 : 20000);
      const timer = setTimeout(() => {
        pending.delete(job);
        reject(makeError('CM_TIMEOUT', 'Steam response timeout'));
      }, timeout);
      pending.set(job, { resolve, reject, timer });
      try {
        socket.send(payload);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(job);
        reject(makeNotSent('CM_SEND_FAILED', 'Send failed'));
      }
    });

    return {
      call: (method, fields, timeoutMs) => send(151, fields, method, timeoutMs),
      send,
      dispose() {
        disposed = true;
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('close', onClose);
        onClose();
      },
    };
  }

  function sha1Hex(bytes) {
    return crypto.subtle.digest('SHA-1', bytes).then((buffer) => hex(new Uint8Array(buffer)));
  }

  function randomName(ext) {
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    return 'showcase_' + hex(bytes) + '.' + ext;
  }

  let activeRequest = null;
  function cloudPut(url, headers, bytes, onProgress, timeout) {
    return new Promise((resolve, reject) => {
      const payload = new Blob([bytes], { type: 'application/octet-stream' });
      const options = {
        method: 'PUT',
        url,
        headers: Object.fromEntries(headers),
        data: payload,
        timeout,
        onload(response) {
          activeRequest = null;
          if (response.status >= 200 && response.status < 300) resolve(response);
          else reject(makeError('CLOUD_HTTP_' + response.status, 'Cloud storage returned ' + response.status));
        },
        onerror() {
          activeRequest = null;
          reject(makeError('CLOUD_NETWORK', 'Cloud storage connection failed'));
        },
        ontimeout() {
          activeRequest = null;
          reject(makeError('CLOUD_TIMEOUT', 'Cloud storage upload timed out'));
        },
        onprogress(event) {
          if (onProgress && event && event.lengthComputable && event.total) onProgress(event.loaded / event.total);
        },
      };
      try {
        activeRequest = GM_xmlhttpRequest(options);
      } catch (error) {
        activeRequest = null;
        reject(makeError('CLOUD_NETWORK', 'Failed to start upload request'));
      }
    });
  }

  function abortActiveRequest() {
    const handle = activeRequest;
    activeRequest = null;
    if (handle && typeof handle.abort === 'function') {
      try { handle.abort(); } catch (error) {}
    }
  }

  async function cancelUpload(cmLink, cloudApp, filename, sha) {
    try {
      await cmLink.call('Cloud.CommitHTTPUpload#1', [[1, 0, 0], [2, 0, cloudApp], [3, 2, sha], [4, 2, filename]], 10000);
    } catch (error) {}
  }

  async function publishOne(job) {
    const { target, steamid, bytes, sha, ext, title, onStage } = job;
    const meta = FULL_HEIGHT_DIMS;
    const visibility = job.visibility || 'public';
    const description = job.description || '';
    const consumer = job.consumer || target.consumer;
    const link = connectCM(steamid);
    const assertAccount = () => {
      if (accountId() !== steamid) throw makeError('ACCOUNT_CHANGED', 'Account changed during upload');
    };
    let filename = '';
    try {
      for (let attempt = 0; attempt < 7; attempt++) {
        assertAccount();
        onStage('Requesting storage from Steam', 0.05);
        filename = randomName(ext);
        const begin = await link.call('Cloud.BeginHTTPUpload#1', [
          [1, 0, target.cloud], [2, 0, bytes.length], [3, 2, filename], [4, 2, sha], [5, 0, 0],
        ], 60000).catch((error) => {
          if (isNotSentRetryable(error) && attempt < 6) return null;
          throw error;
        });
        if (!begin) continue;
        if (begin.eresult !== 1) throw makeError('CLOUD_BEGIN_' + begin.eresult, 'Steam cloud rejected the file (' + begin.eresult + ')');
        const host = fieldText(begin.body, 3);
        const path = fieldText(begin.body, 4);
        const https = fieldNumber(begin.body, 5) === 1;
        const headerPairs = (begin.body[6] || []).map((raw) => {
          const fields = decodeFields(raw);
          return [fieldText(fields, 1), fieldText(fields, 2)];
        });
        const provider = storageProvider(host);
        let request;
        try {
          request = buildStorageRequest(host, path, https, headerPairs, provider);
        } catch (error) {
          await cancelUpload(link, target.cloud, filename, sha);
          if (error.code !== 'CLOUD_REQUEST_UNSUPPORTED') throw error;
          continue;
        }
        onStage('Uploading file', 0.2);
        try {
          await cloudPut(request.url, request.headers, bytes, (ratio) => {
            onStage('Uploading file ' + Math.round(ratio * 100) + '%', 0.2 + ratio * 0.5);
          }, transferDeadline(bytes.length));
        } catch (error) {
          await cancelUpload(link, target.cloud, filename, sha);
          if (!isRetryableStorage(error.code) || attempt >= 2) throw error;
          continue;
        }

        assertAccount();
        onStage('Confirming file', 0.75);
        const commit = await link.call('Cloud.CommitHTTPUpload#1', [
          [1, 0, 1], [2, 0, target.cloud], [3, 2, sha], [4, 2, filename],
        ], 60000).catch((error) => {
          if (isNotSentRetryable(error) && attempt < 6) return null;
          throw error;
        });
        if (!commit) continue;
        if (commit.eresult !== 1 || fieldNumber(commit.body, 1) !== 1) {
          throw makeError('CLOUD_COMMIT_' + commit.eresult, 'Steam cloud did not accept the file (' + commit.eresult + ')');
        }

        assertAccount();
        onStage('Publishing showcase item', 0.85);
        if (target.kind === 'screenshot') {
          const perms = SCREENSHOT_PERMS[visibility] || 8;
          const caption = title;
          const added = await link.send(7301, [
            [1, 0, target.cloud], [2, 2, filename], [3, 2, filename],
            [4, 5, Math.floor(Date.now() / 1000)], [5, 0, meta.w], [6, 0, meta.h],
            [7, 0, perms], [8, 2, caption],
          ], null, 45000).catch((error) => {
            if (isNotSentRetryable(error) && attempt < 6) return null;
            throw error;
          });
          if (!added) continue;
          const result = fieldNumber(added.body, 1);
          const id = fieldId(added.body, 3);
          if (added.emsg !== 7302 || result !== 1 || !isValidPublishedId(id)) {
            throw makeError('PUBLISH_' + result, 'Steam did not accept the screenshot (' + result + ')');
          }
          try {
            const updateFields = [
              [1, 0, consumer], [2, 1, id],
              [15, 0, meta.w], [16, 0, meta.h],
            ];
            if (title === BLANK_TITLE) updateFields.push([3, 2, title]);
            await link.call('PublishedFile.Update#1', updateFields, 20000);
          } catch (error) {}
          return id;
        }
        const visEnum = VISIBILITY_ENUM[visibility] || 0;
        const published = await link.send(7311, [
          [1, 0, target.cloud], [2, 2, filename], [3, 2, filename], [4, 0, consumer],
          [5, 2, title], [6, 2, description], [9, 0, 0], [10, 0, visEnum], [11, 0, target.fileType],
        ], null, 45000).catch((error) => {
          if (isNotSentRetryable(error) && attempt < 6) return null;
          throw error;
        });
        if (!published) continue;
        const result = fieldNumber(published.body, 1);
        const id = fieldId(published.body, 2);
        if (published.emsg !== 7312 || result !== 1 || !isValidPublishedId(id)) {
          throw makeError('PUBLISH_' + result, 'Steam did not publish the item (' + result + ')');
        }
        if (target.kind === 'artwork' || target.kind === 'guide') {
          try {
            await link.call('PublishedFile.Update#1', [
              [1, 0, consumer], [2, 1, id], [15, 0, meta.w], [16, 0, meta.h],
            ], 20000);
          } catch (error) {}
        }
        return id;
      }
      throw makeError('CM_STORAGE_UNSUPPORTED', 'Steam did not provide a usable storage target, please retry later');
    } finally {
      link.dispose();
    }
  }

  // ---------- Panel UI ----------
  const state = {
    mode: 'artwork',
    titleMode: 'filename',
    titleText: '',
    description: '',
    visibility: 'public',
    guideIcon: 'steam',
    collapsed: false,
    items: [],
    busy: false,
    paused: false,
    account: '',
    accountName: '',
    avatar: '',
  };

  let cachedLogoUrl = '';
  let cachedLogoLoading = false;

  function loadPrefs() {
    try {
      const saved = JSON.parse(GM_getValue(STATE_KEY, '{}') || '{}');
      if (TARGETS[saved.mode]) state.mode = saved.mode;
      if (['public', 'friends', 'private'].includes(saved.visibility)) state.visibility = saved.visibility;
      if (['none', 'steam'].includes(saved.guideIcon)) state.guideIcon = saved.guideIcon;
      else state.guideIcon = 'steam';
      state.collapsed = saved.collapsed === true;
    } catch (error) {}
  }

  function savePrefs() {
    try {
      GM_setValue(STATE_KEY, JSON.stringify({
        mode: state.mode,
        visibility: state.visibility,
        guideIcon: state.guideIcon,
        collapsed: state.collapsed,
      }));
    } catch (error) {}
  }

  function loadPanelPos() {
    try {
      const raw = GM_getValue(POS_KEY, '');
      if (!raw) return null;
      const pos = JSON.parse(raw);
      if (typeof pos.x === 'number' && typeof pos.y === 'number') return pos;
    } catch (error) {}
    return null;
  }

  function savePanelPos(panel) {
    try {
      const left = parseFloat(panel.style.left);
      const top = parseFloat(panel.style.top);
      if (Number.isFinite(left) && Number.isFinite(top)) {
        GM_setValue(POS_KEY, JSON.stringify({ x: left, y: top }));
      }
    } catch (error) {}
  }

  const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.panel {
  position: fixed; top: 18px; right: 18px; width: 360px; z-index: 2147483000;
  font: 13px/1.45 "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
  color: #f1edff;
  background-color: #0f0d18;
  background-image:
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='170' height='170' viewBox='0 0 170 170'%3E%3Cpath d='M32 8 C32 20 44 30 56 30 C44 30 32 40 32 52 C32 40 20 30 8 30 C20 30 32 20 32 8Z' fill='%233b2d6e'/%3E%3Cpath d='M70 6 C70 15 79 22 88 22 C79 22 70 29 70 38 C70 29 61 22 52 22 C61 22 70 15 70 6Z' fill='%232c2252'/%3E%3Cpath d='M56 52 C56 58 62 63 68 63 C62 63 56 68 56 74 C56 68 50 63 44 63 C50 63 56 58 56 52Z' fill='%232c2252' opacity='0.9'/%3E%3Cpolygon points='108,26 116,21 114,32' fill='%231c1630'/%3E%3Cpolygon points='138,56 146,50 145,62' fill='%231c1630'/%3E%3C/svg%3E"),
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='170' viewBox='0 0 180 170'%3E%3Cpath d='M42 78 C42 89 53 98 64 98 C53 98 42 107 42 118 C42 107 31 98 20 98 C31 98 42 89 42 78Z' fill='%233b2d6e'/%3E%3Cpath d='M76 112 C76 120 84 127 92 127 C84 127 76 134 76 142 C76 134 68 127 60 127 C68 127 76 120 76 112Z' fill='%232c2252'/%3E%3Cpath d='M22 134 C22 141 29 146 36 146 C29 146 22 151 22 158 C22 151 15 146 8 146 C15 146 22 141 22 134Z' fill='%234c3a87' opacity='0.85'/%3E%3Cpolygon points='112,96 121,91 119,103' fill='%231c1630'/%3E%3Cpolygon points='146,128 155,123 153,135' fill='%231c1630'/%3E%3C/svg%3E"),
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='96' height='96' viewBox='0 0 96 96'%3E%3Cpath d='M-20 20 L20 -20 M-20 52 L52 -20 M-20 84 L84 -20 M12 108 L108 12 M44 108 L108 44 M76 108 L108 76' stroke='%23241d40' stroke-width='1'/%3E%3Cpolygon points='66,22 74,18 71,27' fill='%231a142d'/%3E%3Cpolygon points='18,64 25,61 23,69' fill='%231a142d'/%3E%3Cpolygon points='80,70 87,66 85,75' fill='%231a142d'/%3E%3C/svg%3E");
  background-position: left top, left bottom, 0 0;
  background-repeat: no-repeat, no-repeat, repeat;
  background-size: 170px 170px, 180px 170px, 96px 96px;
  border: 1.5px solid #3c335c;
  border-radius: 16px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, .55), 0 0 0 1px rgba(124, 92, 255, .08) inset;
  overflow: hidden;
  max-height: calc(100vh - 36px); display: flex; flex-direction: column;
}
.panel.collapsed .body, .panel.collapsed .foot, .panel.collapsed .status, .panel.collapsed .summary, .panel.collapsed .credits { display: none; }
.panel.collapsed { max-height: none; }
.head {
  display: flex; align-items: center; gap: 10px; padding: 12px 14px;
  border-bottom: 1px solid #29243b; flex: none;
  background: rgba(15, 13, 24, .68);
  cursor: grab; user-select: none; touch-action: none;
}
.panel.dragging .head { cursor: grabbing; }
.logo-wrap {
  width: 30px; height: 30px; border-radius: 9px; flex: none;
  background: #1c1928; border: 1px solid #3c335c;
  display: grid; place-items: center; overflow: hidden;
}
.logo-wrap img { width: 100%; height: 100%; object-fit: contain; display: none; }
.logo-wrap.loaded img { display: block; }
.logo-wrap.loaded .logo-fallback { display: none; }
.logo-fallback { color: #8a6bff; display: grid; place-items: center; }
.title { font-weight: 700; color: #fff; letter-spacing: 0; flex: 1; font-size: 13.5px; line-height: 1.15; }
.title small { display: block; font-weight: 400; font-size: 10.5px; color: #b1a9cf; margin-top: 2px; }
.iconbtn {
  width: 28px; height: 28px; border: 1.5px solid #3c335c; border-radius: 8px; cursor: pointer;
  background: #1b1826; color: #a99fd0; display: grid; place-items: center; flex: none;
  transition: background .12s, color .12s, border-color .12s;
}
.iconbtn:hover { background: #292340; color: #fff; border-color: #7c5cff; }
.iconbtn:focus-visible, .mode:focus-visible, .vis-buttons button:focus-visible, .primary:focus-visible, .ghost:focus-visible, .credit-pill:focus-visible, .open-link:focus-visible, .x:focus-visible {
  outline: 2px solid #8a6bff; outline-offset: 2px;
}
.body { padding: 12px 14px 10px; overflow-y: auto; flex: 1; background: rgba(15, 13, 24, .35); }
.body::-webkit-scrollbar { width: 6px; }
.body::-webkit-scrollbar-thumb { background: #3a3352; border-radius: 3px; }
.acct { font-size: 11.5px; color: #b1a9cf; display: flex; align-items: center; gap: 8px; padding-left: 2px; margin-bottom: 10px; min-height: 22px; }
.acct > span { display: inline-flex; align-items: center; gap: 7px; min-width: 0; }
.acct img { width: 20px; height: 20px; border-radius: 6px; border: 1px solid #3c335c; flex: none; }
.acct b { color: #f1edff; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #4b4562; border: 1px solid #2a263b; flex: none; }
.dot.on { background: #4ade80; border-color: #276749; box-shadow: 0 0 6px rgba(74, 222, 128, .5); }
.modes {
  display: flex; gap: 2px; margin-bottom: 12px; padding: 3px;
  background: #191622; border: 1.5px solid #5a45a8; border-radius: 14px;
}
.mode {
  flex: 1; min-width: 0; padding: 7px 2px; border-radius: 10px; border: 0;
  background: transparent; color: #b1a9cf; font-size: 11px; font-weight: 600;
  cursor: pointer; transition: background .12s, color .12s;
  text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mode:hover:not(:disabled) { color: #fff; background: rgba(124, 92, 255, .16); }
.mode[aria-pressed="true"] { background: linear-gradient(180deg, #8a6bff, #6c4df0); color: #fff; box-shadow: 0 2px 8px rgba(108, 77, 240, .35); }
.mode:disabled { opacity: .45; cursor: default; }
.drop {
  border: 1.5px dashed #5a45a8; border-radius: 14px; padding: 15px 12px;
  text-align: center; color: #b1a9cf; cursor: pointer; margin-bottom: 13px; font-size: 12px;
  background: rgba(25, 22, 34, .65);
  transition: border-color .12s, background .12s, color .12s;
}
.drop:hover, .drop.over { border-color: #8a6bff; background: rgba(124, 92, 255, .12); color: #fff; }
.drop b { color: #fff; font-weight: 600; }
.list { list-style: none; margin: 0 0 12px; padding: 0 2px 0 0; max-height: 205px; overflow-y: auto; }
.list::-webkit-scrollbar { width: 6px; }
.list::-webkit-scrollbar-thumb { background: #3a3352; border-radius: 3px; }
.item { display: flex; gap: 8px; padding: 7px; border-radius: 10px; background: #1b1826; border: 1px solid #2e2942; margin-bottom: 6px; align-items: center; }
.item.group-start { border-top: 2px solid #7c5cff; }
.item.ok { background: rgba(74, 222, 128, .08); border-color: rgba(74, 222, 128, .25); }
.item.bad { background: rgba(248, 113, 113, .09); border-color: rgba(248, 113, 113, .3); }
.item img.thumb { width: 42px; height: 42px; object-fit: cover; border-radius: 8px; background: #0f0e14; border: 1px solid #322c46; flex: none; }
.meta { flex: 1; min-width: 0; }
.meta .name { font-size: 12px; color: #f1edff; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.meta .sub { font-size: 11px; color: #b1a9cf; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
.bar { height: 3px; border-radius: 2px; background: #2b263d; margin-top: 5px; overflow: hidden; }
.bar > i { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #7c5cff, #a78bfa); transition: width .2s; }
.item.new .bar, .item.bad .bar { display: none; }
.item.ok .bar > i { background: linear-gradient(90deg, #4ade80, #22c55e); }
.x { border: 0; background: none; color: #b1a9cf; cursor: pointer; font-size: 16px; padding: 2px 6px; line-height: 1; border-radius: 6px; }
.x:hover { color: #f87171; background: rgba(248, 113, 113, .12); }
.x:disabled { opacity: .4; cursor: default; }
.x:disabled:hover { color: #b1a9cf; background: none; }
.open-link {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600;
  background: #251f3a; color: #c4b5fd; border: 1px solid #5a45a8;
  text-decoration: none; cursor: pointer; flex: none; white-space: nowrap;
}
.open-link:hover { background: #7c5cff; color: #fff; border-color: #7c5cff; }
.spinner {
  width: 13px; height: 13px; border: 2px solid rgba(255, 255, 255, .14);
  border-top-color: #8a6bff; border-radius: 50%;
  animation: ssu-spin .8s linear infinite; flex: none;
}
@keyframes ssu-spin { to { transform: rotate(360deg); } }
.field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 13px; }
.field-label {
  display: inline-block; align-self: flex-start;
  font-size: 10.5px; font-weight: 600; line-height: 1.25;
  color: #ddd4ff; background: #2b2444; border: 1px solid #493c7a; border-bottom: 0;
  padding: 2px 9px 3px; border-radius: 999px 999px 999px 4px;
  margin-left: 8px; margin-bottom: -6px; position: relative; z-index: 2;
}
.field-row { display: flex; gap: 6px; align-items: center; }
.text-input {
  flex: 1; background: #1a1724; border: 1.5px solid #5a45a8;
  color: #f1edff; border-radius: 12px; padding: 8px 10px; font-size: 12.5px;
  font-family: inherit; transition: border-color .12s, box-shadow .12s;
}
.text-input:focus { outline: none; border-color: #8a6bff; box-shadow: 0 0 0 2px rgba(124, 92, 255, .18); }
.text-input::placeholder { color: #82799f; font-size: 11.5px; }
textarea.text-input { resize: vertical; min-height: 44px; }
.vis-buttons {
  display: flex; gap: 2px; padding: 3px;
  background: #191622; border: 1.5px solid #5a45a8; border-radius: 999px;
}
.vis-buttons button {
  flex: 1; padding: 6px 0; font-size: 11px; font-weight: 600;
  border-radius: 999px; border: 0; background: transparent; color: #b1a9cf; cursor: pointer;
  transition: background .12s, color .12s;
}
.vis-buttons button:hover:not(:disabled) { color: #fff; background: rgba(124, 92, 255, .16); }
.vis-buttons button[aria-pressed="true"] { background: linear-gradient(180deg, #8a6bff, #6c4df0); color: #fff; }
.vis-buttons button:disabled { opacity: .45; cursor: default; }
.summary {
  padding: 6px 14px; font-size: 11px; color: #b1a9cf;
  border-top: 1px solid #29243b; flex: none; display: none;
  background: rgba(15, 13, 24, .8);
}
.foot {
  display: flex; gap: 8px; padding: 10px 14px 12px; flex: none;
  border-top: 1px solid #29243b; background: rgba(15, 13, 24, .55); align-items: center;
}
.primary {
  flex: 1; border: 0; border-radius: 999px; padding: 10px 0; font-size: 12.5px; font-weight: 600;
  cursor: pointer; background: linear-gradient(180deg, #8a6bff, #6c4df0); color: #fff;
  box-shadow: 0 4px 14px rgba(108, 77, 240, .35); transition: filter .12s, opacity .12s;
}
.primary:hover:not(:disabled) { filter: brightness(1.09); }
.primary:disabled { background: #211d30; color: #8f86ad; box-shadow: 0 0 0 1.5px #2e2942 inset; cursor: default; }
.ghost {
  border: 1px solid transparent; background: transparent; color: #b1a9cf;
  border-radius: 999px; padding: 9px 12px; font-size: 11.5px; font-weight: 500; cursor: pointer;
  transition: background .12s, color .12s, border-color .12s;
}
.ghost:hover:not(:disabled) { color: #fff; background: #221d33; border-color: #493c7a; }
.ghost:disabled { opacity: .55; cursor: default; }
.status {
  padding: 7px 14px 9px; font-size: 11px; color: #b1a9cf; min-height: 14px; flex: none;
  border-top: 1px solid #29243b; background: rgba(15, 13, 24, .65);
}
.status:empty { display: none; }
.status.err { color: #f87171; }
.link { color: #a78bfa; text-decoration: none; font-weight: 600; }
.link:hover { text-decoration: underline; }
.credits {
  display: flex; gap: 6px; padding: 7px 14px 9px; flex: none;
  border-top: 1px solid #29243b; background: rgba(15, 13, 24, .65);
  justify-content: center; flex-wrap: wrap;
}
.credit-pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 4px 9px; border-radius: 999px;
  background: #1b1826; border: 1px solid #2e2942;
  color: #c4b5fd; font-size: 10.5px; font-weight: 600;
  text-decoration: none; white-space: nowrap;
  transition: background .12s, border-color .12s, color .12s, opacity .12s;
  opacity: .88;
}
.credit-pill:hover { background: #251f3a; border-color: #7c5cff; color: #fff; opacity: 1; }
.credit-pill svg { flex: none; }
.ic-steam { color: #66c0f4; }
.ic-deviantart { color: #4dc47d; }
.ic-kofi { color: #ff7a70; }
`;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgIcon(path, size) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    return svg;
  }

  function creditIcon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    svg.classList.add('ic-' + kind);
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    if (kind === 'steam') {
      p.setAttribute('d', 'M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.252 0-2.265-1.014-2.265-2.265z');
    } else if (kind === 'deviantart') {
      p.setAttribute('d', 'M19.207 4.794l.23-.43V0H15.07l-3.4 6.356-.25.47H4.753v5.354h3.565l-.257.476L4.752 19.03V24h4.367l3.422-6.39.246-.46h6.592v-5.355h-3.6l.246-.46 3.182-6.541z');
    } else if (kind === 'kofi') {
      p.setAttribute('fill-rule', 'evenodd');
      p.setAttribute('d', 'M4 5H17A2 2 0 0 1 19 7V13A5 5 0 0 1 14 18H7A5 5 0 0 1 2 13V7A2 2 0 0 1 4 5ZM10.5 15.3C10.5 15.3 6.8 12 6.8 9.7C6.8 8.4 7.8 7.5 9 7.5C9.8 7.5 10.3 7.9 10.5 8.4C10.7 7.9 11.2 7.5 12 7.5C13.2 7.5 14.2 8.4 14.2 9.7C14.2 12 10.5 15.3 10.5 15.3ZM19 8H20.5A3.5 3.5 0 0 1 20.5 15H19V13H20.5A1.5 1.5 0 0 0 20.5 10H19V8Z');
    }
    svg.append(p);
    return svg;
  }

  const CUBE_PATH = 'M8 2l6 3.5v5L8 14l-6-3.5v-5L8 2z M2 5.5l6 3.5 6-3.5 M8 9v5';

  function loadLogo(wrap, img) {
    if (cachedLogoUrl) {
      img.src = cachedLogoUrl;
      wrap.classList.add('loaded');
      return;
    }
    if (cachedLogoLoading) return;
    cachedLogoLoading = true;
    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url: LOGO_URL,
        responseType: 'blob',
        timeout: 10000,
        onload(response) {
          cachedLogoLoading = false;
          if (response.status >= 200 && response.status < 300 && response.response) {
            cachedLogoUrl = URL.createObjectURL(response.response);
            img.src = cachedLogoUrl;
            wrap.classList.add('loaded');
          }
        },
        onerror() { cachedLogoLoading = false; },
        ontimeout() { cachedLogoLoading = false; },
      });
    } catch (error) {
      cachedLogoLoading = false;
    }
  }

  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return null;
    const host = document.createElement('div');
    host.id = PANEL_ID;
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    const panel = el('div', 'panel');

    const head = el('div', 'head');
    const logoWrap = el('div', 'logo-wrap');
    const logoImg = el('img');
    logoImg.alt = '';
    const logoFallback = el('span', 'logo-fallback');
    logoFallback.append(svgIcon(CUBE_PATH, 18));
    logoWrap.append(logoImg, logoFallback);

    const titleWrap = el('div', 'title');
    titleWrap.append(document.createTextNode('All-In-One Uploader'));
    const sub = el('small', '', 'by Precision Artwork');
    titleWrap.append(sub);
    const collapse = el('button', 'iconbtn');
    collapse.title = 'Collapse panel';
    collapse.setAttribute('aria-label', 'Collapse panel');
    collapse.setAttribute('aria-expanded', 'true');
    const iconMinus = svgIcon('M3 8h10');
    const iconPlus = svgIcon('M8 3v10 M3 8h10');
    iconPlus.style.display = 'none';
    collapse.append(iconMinus, iconPlus);
    head.append(logoWrap, titleWrap, collapse);

    const body = el('div', 'body');
    const account = el('div', 'acct');
    const dot = el('span', 'dot');
    const accountText = el('span', '', 'Steam login not detected');
    account.append(dot, accountText);

    const modes = el('div', 'modes');
    const modeButtons = modeDefs.map((def) => {
      const button = el('button', 'mode', def.label);
      button.dataset.mode = def.key;
      modes.append(button);
      return button;
    });

    const drop = el('div', 'drop');
    drop.append(document.createTextNode('Drag images here, or '));
    drop.append(el('b', '', 'click to select'));
    drop.append(el('br'));
    const hint = el('span', '', 'GIF / PNG / JPG / WebP / HEIC / AVIF / BMP · max 5 MB each');
    hint.style.fontSize = '10.5px';
    drop.append(hint);
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.accept = 'image/gif,image/png,image/jpeg,image/apng,image/webp,image/heic,image/heif,image/avif,image/bmp';
    fileInput.style.display = 'none';

    const list = el('ul', 'list');

    const titleSection = el('div', 'field');
    const titleLabel = el('label', 'field-label', 'Title');
    const titleRow = el('div', 'field-row');
    const titleInput = el('input', 'text-input');
    titleInput.type = 'text';
    titleInput.placeholder = 'Custom title (overrides Filename / Hide title)';
    titleInput.maxLength = 64;
    titleRow.append(titleInput);
    titleSection.append(titleLabel, titleRow);

    const titleModeSection = el('div', 'field');
    const titleModeLabel = el('label', 'field-label', 'Title mode');
    const titleModeRow = el('div', 'vis-buttons');
    const filenameButton = el('button', '', 'Filename');
    filenameButton.type = 'button';
    filenameButton.dataset.title = 'filename';
    const hideTitleButton = el('button', '', 'Hide title');
    hideTitleButton.type = 'button';
    hideTitleButton.dataset.title = 'blank';
    titleModeRow.append(filenameButton, hideTitleButton);
    titleModeSection.append(titleModeLabel, titleModeRow);

    const descSection = el('div', 'field');
    const descLabel = el('label', 'field-label', 'Description');
    const descInput = el('textarea', 'text-input');
    descInput.placeholder = 'Optional description';
    descInput.maxLength = 8000;
    descInput.rows = 2;
    descSection.append(descLabel, descInput);

    const visSection = el('div', 'field');
    const visLabel = el('label', 'field-label', 'Visibility');
    const visRow = el('div', 'vis-buttons');
    const visButtons = ['public', 'friends', 'private'].map((key) => {
      const label = key[0].toUpperCase() + key.slice(1);
      const button = el('button', '', label);
      button.type = 'button';
      button.dataset.visibility = key;
      visRow.append(button);
      return button;
    });
    visSection.append(visLabel, visRow);

    const guideSection = el('div', 'field');
    const guideLabel = el('label', 'field-label', 'Guide icon');
    const guideRow = el('div', 'vis-buttons');
    const guideButtons = [['none', 'No icon'], ['steam', 'Steam icon']].map(([key, label]) => {
      const button = el('button', '', label);
      button.type = 'button';
      button.dataset.guideIcon = key;
      guideRow.append(button);
      return button;
    });
    guideSection.append(guideLabel, guideRow);

    const summary = el('div', 'summary');

    const foot = el('div', 'foot');
    const uploadButton = el('button', 'primary', 'Start Upload');
    const clearButton = el('button', 'ghost', 'Clear');
    foot.append(uploadButton, clearButton);

    const status = el('div', 'status', '');

    const credits = el('div', 'credits');
    const creditLinks = [
      { kind: 'steam', label: 'Steam', url: 'https://steamcommunity.com/profiles/76561198022870534' },
      { kind: 'deviantart', label: 'DeviantArt', url: 'https://www.deviantart.com/precisionartwork' },
      { kind: 'kofi', label: 'Ko-Fi', url: 'https://ko-fi.com/precision_artwork' },
    ];
    for (const c of creditLinks) {
      const a = el('a', 'credit-pill');
      a.href = c.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = c.label;
      a.append(creditIcon(c.kind), document.createTextNode(c.label));
      credits.append(a);
    }

    body.append(account, modes, drop, list, titleSection, titleModeSection, descSection, visSection, guideSection);
    panel.append(head, body, summary, foot, status, credits);
    root.append(style, panel, fileInput);
    document.documentElement.append(host);

    loadLogo(logoWrap, logoImg);
    return {
      host, panel, head, collapseBtn: collapse, iconMinus, iconPlus, drop, fileInput, list, modeButtons,
      titleSection, titleInput, titleModeRow, filenameButton, hideTitleButton,
      visSection, visButtons, descSection, descInput,
      guideSection, guideButtons,
      summary, uploadButton, clearButton, status, account, dot, accountText, credits,
    };
  }

  let ui = null;

  function constrainPanel() {
    if (!ui || !ui.panel) return;
    if (!ui.panel.style.left) return;
    const rect = ui.panel.getBoundingClientRect();
    const maxLeft = Math.max(0, window.innerWidth - rect.width);
    const maxTop = Math.max(0, window.innerHeight - rect.height);
    let left = parseFloat(ui.panel.style.left) || 0;
    let top = parseFloat(ui.panel.style.top) || 0;
    left = Math.min(Math.max(0, left), maxLeft);
    top = Math.min(Math.max(0, top), maxTop);
    ui.panel.style.left = left + 'px';
    ui.panel.style.top = top + 'px';
  }

  function applyCollapsed(collapsed) {
    if (!ui || !ui.panel) return;
    ui.panel.classList.toggle('collapsed', collapsed);
    if (ui.iconMinus) ui.iconMinus.style.display = collapsed ? 'none' : '';
    if (ui.iconPlus) ui.iconPlus.style.display = collapsed ? '' : 'none';
    if (ui.collapseBtn) {
      ui.collapseBtn.title = collapsed ? 'Expand panel' : 'Collapse panel';
      ui.collapseBtn.setAttribute('aria-label', collapsed ? 'Expand panel' : 'Collapse panel');
      ui.collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    }
    requestAnimationFrame(() => constrainPanel());
    if (!collapsed) void detectAccount();
  }

  function applyPanelPos() {
    if (!ui || !ui.panel) return;
    const pos = loadPanelPos();
    if (pos) {
      ui.panel.style.left = pos.x + 'px';
      ui.panel.style.top = pos.y + 'px';
      ui.panel.style.right = 'auto';
      ui.panel.style.bottom = 'auto';
      constrainPanel();
    }
  }

  function bindDrag() {
    const panel = ui.panel;
    const head = ui.head;
    let drag = null;

    head.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.target && event.target.closest && event.target.closest('.iconbtn')) return;
      const rect = panel.getBoundingClientRect();
      if (!panel.style.left) {
        panel.style.left = rect.left + 'px';
        panel.style.top = rect.top + 'px';
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';
      }
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startLeft: parseFloat(panel.style.left) || rect.left,
        startTop: parseFloat(panel.style.top) || rect.top,
      };
      panel.classList.add('dragging');
      try { head.setPointerCapture(event.pointerId); } catch (error) {}
      event.preventDefault();
    });

    head.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      const rect = panel.getBoundingClientRect();
      const maxLeft = Math.max(0, window.innerWidth - rect.width);
      const maxTop = Math.max(0, window.innerHeight - rect.height);
      const left = Math.min(Math.max(0, drag.startLeft + dx), maxLeft);
      const top = Math.min(Math.max(0, drag.startTop + dy), maxTop);
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
    });

    const endDrag = (event) => {
      if (!drag || (event && event.pointerId !== drag.pointerId)) return;
      drag = null;
      panel.classList.remove('dragging');
      try { head.releasePointerCapture(event.pointerId); } catch (error) {}
      savePanelPos(panel);
    };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);

    head.addEventListener('dblclick', (event) => {
      if (event.target && event.target.closest && event.target.closest('.iconbtn')) return;
      panel.style.left = '';
      panel.style.top = '';
      panel.style.right = '';
      panel.style.bottom = '';
      try { GM_setValue(POS_KEY, ''); } catch (error) {}
    });

    window.addEventListener('resize', constrainPanel);
  }

  function updateModeFields() {
    const kind = TARGETS[state.mode].kind;
    const showDesc = (kind === 'publish' || kind === 'artwork');
    const showGuide = (kind === 'guide');
    ui.descSection.style.display = showDesc ? '' : 'none';
    ui.visSection.style.display = '';
    ui.guideSection.style.display = showGuide ? '' : 'none';
  }

  function renderModes() {
    for (const button of ui.modeButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
      button.disabled = state.busy;
    }
    updateModeFields();
  }

  function renderTitleFields() {
    ui.titleInput.value = state.titleText;
    ui.titleInput.disabled = state.busy;
    ui.filenameButton.disabled = state.busy;
    ui.hideTitleButton.disabled = state.busy;
    const hasCustom = state.titleText.trim().length > 0;
    ui.filenameButton.setAttribute('aria-pressed', String(!hasCustom && state.titleMode === 'filename'));
    ui.hideTitleButton.setAttribute('aria-pressed', String(!hasCustom && state.titleMode === 'blank'));
  }

  function renderVisibility() {
    for (const button of ui.visButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.visibility === state.visibility));
      button.disabled = state.busy;
    }
  }

  function renderGuideIcon() {
    for (const button of ui.guideButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.guideIcon === state.guideIcon));
      button.disabled = state.busy;
    }
  }

  function renderDescription() {
    ui.descInput.value = state.description;
    ui.descInput.disabled = state.busy;
  }

  function renderAccount() {
    ui.dot.className = 'dot' + (state.account ? ' on' : '');
    if (!state.account) {
      ui.accountText.textContent = IS_CHAT ? 'Not logged in — sign in to Steam Chat' : 'Open Steam Chat page';
      return;
    }
    ui.accountText.replaceChildren();
    if (state.avatar) {
      const img = el('img');
      img.src = state.avatar;
      img.alt = '';
      ui.accountText.append(img);
    }
    const name = el('b', '', state.accountName || state.account);
    ui.accountText.append(name);
  }

  function renderSummary() {
    if (!ui || !ui.summary) return;
    let ready = 0, busy = 0, ok = 0, bad = 0;
    for (const item of state.items) {
      if (item.status === 'new') ready++;
      else if (item.status === 'busy') busy++;
      else if (item.status === 'ok') ok++;
      else if (item.status === 'bad') bad++;
    }
    const parts = [];
    if (ready) parts.push(ready + ' ready');
    if (busy) parts.push(busy + ' uploading');
    if (ok) parts.push(ok + ' uploaded');
    if (bad) parts.push(bad + ' failed');
    if (state.items.length && parts.length) {
      ui.summary.textContent = parts.join(' · ');
      ui.summary.style.display = '';
    } else {
      ui.summary.textContent = '';
      ui.summary.style.display = 'none';
    }
  }

  function updateItemDom(item) {
    if (!item || !item.el || !item.el.isConnected) return;
    const sub = item.el.querySelector('.sub');
    if (sub) sub.textContent = item.detail || '';
    const fill = item.el.querySelector('.bar > i');
    if (fill) fill.style.width = Math.round((item.progress || 0) * 100) + '%';
  }

  function moveToDone(item) {
    const idx = state.items.indexOf(item);
    if (idx < 0) return;
    state.items.splice(idx, 1);
    let insertAt = state.items.findIndex((x) => x.status === 'ok' || x.status === 'bad');
    if (insertAt < 0) insertAt = state.items.length;
    state.items.splice(insertAt, 0, item);
  }

  function renderList() {
    ui.list.replaceChildren();
    const slots = TARGETS[state.mode].slots;
    state.items.forEach((item, index) => {
      const li = el('li', 'item');
      item.el = li;
      if (item.status === 'new') li.classList.add('new');
      if (slots > 1 && index > 0 && index % slots === 0) li.classList.add('group-start');
      if (item.status === 'ok') li.classList.add('ok');
      if (item.status === 'bad') li.classList.add('bad');
      const thumb = el('img', 'thumb');
      thumb.src = item.url;
      thumb.alt = '';
      const meta = el('div', 'meta');
      const name = el('div', 'name', item.file.name);
      name.title = item.file.name;
      const sub = el('div', 'sub', item.detail || '');
      const bar = el('div', 'bar');
      const fill = el('i');
      fill.style.width = Math.round((item.progress || 0) * 100) + '%';
      bar.append(fill);
      meta.append(name, sub, bar);
      const remove = el('button', 'x', '×');
      remove.title = 'Remove';
      remove.disabled = state.busy;
      remove.addEventListener('click', () => {
        if (state.busy) return;
        URL.revokeObjectURL(item.url);
        state.items = state.items.filter((entry) => entry !== item);
        renderList();
        refreshControls();
      });
      li.append(thumb, meta);
      if (item.status === 'busy') {
        li.append(el('span', 'spinner'));
      }
      if (item.status === 'ok' && item.id) {
        const open = el('a', 'open-link', 'Open');
        open.href = 'https://steamcommunity.com/sharedfiles/filedetails/?id=' + item.id;
        open.target = '_blank';
        open.rel = 'noopener';
        open.title = 'Open in Steam';
        li.append(open);
      }
      li.append(remove);
      ui.list.append(li);
    });
    renderSummary();
  }

  function refreshControls() {
    renderModes();
    renderTitleFields();
    renderVisibility();
    renderGuideIcon();
    renderDescription();
    renderSummary();
    const pending = state.items.some((item) => item.status !== 'ok');
    ui.uploadButton.textContent = state.busy
      ? (state.paused ? 'Resume Upload' : 'Pause')
      : (state.paused ? 'Retry Failed' : 'Start Upload');
    ui.uploadButton.disabled = state.busy ? false : (!state.items.length || !pending);
    ui.clearButton.disabled = state.busy || !state.items.length;
    ui.fileInput.disabled = state.busy;
    ui.drop.style.display = state.busy ? 'none' : '';
    for (const btn of ui.list.querySelectorAll('.x')) btn.disabled = state.busy;
  }

  function resetBatchFields() {
    state.titleText = '';
    state.titleMode = 'filename';
    state.description = '';
    if (ui) {
      ui.titleInput.value = '';
      ui.descInput.value = '';
    }
    renderTitleFields();
    renderDescription();
  }

  function setStatus(text, isError) {
    ui.status.textContent = text || '';
    ui.status.className = 'status' + (isError ? ' err' : '');
  }

  async function detectAccount(force) {
    if (!force && (document.hidden || (ui && ui.panel.classList.contains('collapsed')))) return;
    const id = accountId();
    if (!id) {
      state.account = '';
      state.accountName = '';
      state.avatar = '';
      renderAccount();
      return;
    }
    if (state.account === id && state.accountName) {
      renderAccount();
      return;
    }
    state.account = id;
    renderAccount();
    try {
      const response = await fetch('https://steamcommunity.com/profiles/' + id + '?xml=1');
      const text = await response.text();
      const avatarMatch = text.match(/<avatarMedium><!\[CDATA\[([^\]]+)\]\]><\/avatarMedium>/);
      const nameMatch = text.match(/<steamID><!\[CDATA\[([^\]]+)\]\]><\/steamID>/);
      state.avatar = avatarMatch ? avatarMatch[1] : '';
      state.accountName = nameMatch ? nameMatch[1] : '';
    } catch (error) {}
    renderAccount();
  }

  function addFiles(fileList) {
    if (state.busy) return;
    const newItems = [];
    for (const file of Array.from(fileList)) {
      const item = {
        file,
        original: file,
        base: null,
        baseKind: '',
        srcKind: '',
        convNote: '',
        url: URL.createObjectURL(file),
        progress: 0,
        detail: 'Detecting format...',
        status: 'new',
        id: '',
        dims: null,
        el: null,
      };
      newItems.push(item);
      void prepareItem(item);
    }
    state.items = newItems.reverse().concat(state.items);
    renderList();
    refreshControls();
  }

  async function prepareItem(item) {
    try {
      await ensureBase(item);
      if (item.status === 'bad') { renderList(); refreshControls(); return; }
      await finalizeItem(item);
    } catch (error) {
      item.status = 'bad';
      item.detail = friendlyError(error);
    }
    renderList();
    refreshControls();
  }

  async function finalizeItem(item) {
    URL.revokeObjectURL(item.url);
    item.file = item.base;
    item.url = URL.createObjectURL(item.file);
    const probe = await decodeImage(item.file);
    item.dims = { w: probe.naturalWidth, h: probe.naturalHeight };
    item.detail = [item.convNote, item.dims.w + ' × ' + item.dims.h + ' · ' + formatBytes(item.file.size)]
      .filter(Boolean).join(' · ');
    item.status = item.file.size > MAX_BYTES ? 'bad' : 'new';
    if (item.status === 'bad') item.detail = 'File is larger than 5 MB.';
  }

  function decodeImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(makeError('DECODE', 'Image decode failed')); };
      img.src = url;
    });
  }

  function canvasBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(makeError('ENCODE', 'Encode failed'))), type, quality);
    });
  }

  async function encodeWithLadder(canvas, preferPng) {
    if (preferPng) {
      const png = await canvasBlob(canvas, 'image/png');
      if (png.size <= MAX_BYTES) return { blob: png, note: '' };
      const jpg = await canvasBlob(canvas, 'image/jpeg', 0.92);
      return { blob: jpg, note: 'PNG too big, converted to JPG (alpha lost)' };
    }
    for (const quality of [0.92, 0.85, 0.78]) {
      const blob = await canvasBlob(canvas, 'image/jpeg', quality);
      if (blob.size <= MAX_BYTES) return { blob, note: quality < 0.92 ? 'compressed q' + quality : '' };
    }
    throw makeError('TOO_BIG', 'Still over 5 MB after resize');
  }

  async function ensureBase(item) {
    const head = new Uint8Array(await item.original.slice(0, 4096).arrayBuffer());
    const kind = imageKind(head);
    item.srcKind = kind || 'unknown';
    if (kind === 'webp' && webpAnimated(head)) { item.status = 'bad'; item.detail = 'Animated WebP not supported, use GIF'; return; }
    if (kind === 'avifs') { item.status = 'bad'; item.detail = 'Animated AVIF not supported, use GIF'; return; }
    if (!kind) { item.status = 'bad'; item.detail = 'Unsupported format'; return; }
    if (!needsConversion(kind)) { item.base = item.original; item.baseKind = kind; return; }
    let blob;
    let note = '';
    if (kind === 'heic') {
      let img = null;
      try { img = await decodeImage(item.original); } catch (error) {}
      if (img) {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        const ladder = await encodeWithLadder(canvas, false);
        blob = ladder.blob;
        note = ladder.note;
      } else {
        if (typeof heic2any === 'undefined') throw makeError('HEIC_LIB', 'HEIC decoder not loaded');
        const out = await withTimeout(
          heic2any({ blob: item.original, toType: 'image/jpeg', quality: 0.92 }),
          HEIC_LIB_TIMEOUT, 'HEIC_TIMEOUT',
          'HEIC decode blocked by page CSP; convert to JPG/PNG first',
        );
        blob = Array.isArray(out) ? out[0] : out;
      }
      item.srcKind = 'heic';
      if (blob.size > MAX_BYTES) {
        const img2 = await decodeImage(new File([blob], 'heic.jpg', { type: 'image/jpeg' }));
        const canvas2 = document.createElement('canvas');
        canvas2.width = img2.naturalWidth;
        canvas2.height = img2.naturalHeight;
        canvas2.getContext('2d').drawImage(img2, 0, 0);
        const ladder2 = await encodeWithLadder(canvas2, false);
        blob = ladder2.blob;
        note = [note, ladder2.note].filter(Boolean).join(' · ');
      }
      item.baseKind = 'jpg';
    } else {
      const img = await decodeImage(item.original);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext('2d').drawImage(img, 0, 0);
      const ladder = await encodeWithLadder(canvas, kind === 'webp' && webpAlpha(head));
      blob = ladder.blob;
      note = ladder.note;
      item.baseKind = blob.type === 'image/png' ? 'png' : 'jpg';
    }
    const baseName = item.original.name.replace(/\.[^.]+$/, '') + (item.baseKind === 'png' ? '.png' : '.jpg');
    item.base = new File([blob], baseName, { type: blob.type });
    item.convNote = kind.toUpperCase() + ' -> ' + item.baseKind.toUpperCase() + (note ? ' · ' + note : '');
  }

  function formatBytes(size) {
    if (size < 1024) return size + ' B';
    if (size < 1048576) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1048576).toFixed(2) + ' MB';
  }

  async function runQueue() {
    if (state.busy) {
      state.paused = true;
      abortActiveRequest();
      setStatus('Paused');
      refreshControls();
      return;
    }
    const todo = state.items.filter((item) => item.status !== 'ok').reverse();
    if (!todo.length) return;
    state.busy = true;
    state.paused = false;
    refreshControls();

    const target = TARGETS[state.mode];
    let index = 0;
    try {
      const steamid = await waitAccount(20000);
      if (!steamid) throw makeError('STEAM_LOGIN', 'Please sign in to Steam Chat first');
      state.account = steamid;
      await detectAccount(true);
      for (const item of todo) {
        if (state.paused) break;
        if (item.status === 'ok') continue;
        index += 1;
        item.status = 'busy';
        item.progress = 0;
        renderList();
        try {
          const raw = new Uint8Array(await item.file.arrayBuffer());
          if (raw.length > MAX_BYTES) throw makeError('TOO_BIG', 'File exceeds 5 MB');
          const kind = imageKind(raw);
          if (!kind) throw makeError('BAD_FILE', 'Not GIF / PNG / JPG');
          let bytes = raw;
          if (kind === 'gif') bytes = patchGifTail(raw);
          else if (kind === 'png' && isApng(raw)) bytes = patchApngTail(raw);
          const sha = await sha1Hex(bytes);
          const ext = kind === 'jpg' ? 'jpg' : kind;
          const consumer = target.kind === 'guide'
            ? (state.guideIcon === 'steam' ? 753 : 760)
            : target.consumer;
          const id = await publishOne({
            target,
            steamid,
            bytes,
            sha,
            ext,
            consumer,
            title: titleFor(state.titleMode, index, item.file.name, state.titleText),
            description: state.description,
            visibility: state.visibility,
            onStage(text, ratio) {
              item.detail = text;
              item.progress = Math.min(0.98, ratio);
              updateItemDom(item);
            },
          });
          item.status = 'ok';
          item.id = id;
          item.progress = 1;
          item.detail = 'Published · ' + id;
          moveToDone(item);
          renderList();
        } catch (error) {
          if (error.code === 'CLOUD_TIMEOUT' || error.code === 'CM_DISCONNECTED') {
            item.status = 'new';
            item.detail = friendlyError(error);
          } else {
            item.status = 'bad';
            item.detail = friendlyError(error);
            moveToDone(item);
          }
          renderList();
          throw error;
        }
      }
      const ok = state.items.filter((item) => item.status === 'ok').length;
      setStatus(ok ? 'Done: ' + ok + '. Pick them in Showcase Manager' : '');
      if (ok) {
        const link = el('a', 'link', 'Open Showcase Manager');
        link.href = 'https://steamcommunity.com/profiles/' + steamid + '/edit/showcases';
        link.target = '_blank';
        link.rel = 'noopener';
        ui.status.append(document.createTextNode(' · '), link);
      }
      if (!state.paused) resetBatchFields();
    } catch (error) {
      setStatus(friendlyError(error), true);
    } finally {
      state.busy = false;
      state.paused = false;
      refreshControls();
    }
  }

  function bindPanel() {
    ui = buildPanel();
    if (!ui) return;
    applyCollapsed(state.collapsed);
    applyPanelPos();
    bindDrag();
    ui.collapseBtn.addEventListener('click', () => {
      state.collapsed = !state.collapsed;
      savePrefs();
      applyCollapsed(state.collapsed);
    });
    for (const button of ui.modeButtons) {
      button.addEventListener('click', () => {
        if (state.busy) return;
        state.mode = button.dataset.mode;
        savePrefs();
        renderList();
        refreshControls();
      });
    }
    ui.titleInput.addEventListener('input', () => {
      state.titleText = ui.titleInput.value;
      renderTitleFields();
    });
    ui.filenameButton.addEventListener('click', () => {
      if (state.busy) return;
      state.titleText = '';
      state.titleMode = 'filename';
      ui.titleInput.value = '';
      renderTitleFields();
    });
    ui.hideTitleButton.addEventListener('click', () => {
      if (state.busy) return;
      state.titleText = '';
      state.titleMode = 'blank';
      ui.titleInput.value = '';
      renderTitleFields();
    });
    for (const button of ui.visButtons) {
      button.addEventListener('click', () => {
        if (state.busy) return;
        state.visibility = button.dataset.visibility;
        savePrefs();
        renderVisibility();
      });
    }
    for (const button of ui.guideButtons) {
      button.addEventListener('click', () => {
        if (state.busy) return;
        state.guideIcon = button.dataset.guideIcon;
        savePrefs();
        renderGuideIcon();
      });
    }
    ui.descInput.addEventListener('input', () => {
      state.description = ui.descInput.value;
    });
    ui.drop.addEventListener('click', () => ui.fileInput.click());
    ui.fileInput.addEventListener('change', () => {
      addFiles(ui.fileInput.files);
      ui.fileInput.value = '';
    });
    ui.drop.addEventListener('dragover', (event) => {
      event.preventDefault();
      ui.drop.classList.add('over');
    });
    ui.drop.addEventListener('dragleave', () => ui.drop.classList.remove('over'));
    ui.drop.addEventListener('drop', (event) => {
      event.preventDefault();
      ui.drop.classList.remove('over');
      if (event.dataTransfer && event.dataTransfer.files) addFiles(event.dataTransfer.files);
    });
    ui.uploadButton.addEventListener('click', () => {
      if (state.paused && !state.busy) {
        for (const item of state.items) {
          if (item.status === 'bad') {
            item.status = 'new';
            item.detail = formatBytes(item.file.size);
          }
        }
        state.paused = false;
        renderList();
      }
      void runQueue();
    });
    ui.clearButton.addEventListener('click', () => {
      if (state.busy) return;
      for (const item of state.items) URL.revokeObjectURL(item.url);
      state.items = [];
      renderList();
      refreshControls();
      setStatus('');
    });
    window.addEventListener('focus', () => { void detectAccount(); });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void detectAccount();
    });
    setInterval(() => { void detectAccount(); }, 15000);
    state.mode = TARGETS[state.mode] ? state.mode : 'artwork';
    renderModes();
    renderList();
    renderAccount();
    refreshControls();
    void detectAccount(true);
  }

  function init() {
    loadPrefs();
    if (IS_CHAT) {
      bindPanel();
      return;
    }
  }

  try {
    GM_registerMenuCommand('Open Showcase Upload Panel', () => {
      if (IS_CHAT && ui) return;
      openTab('https://steamcommunity.com/chat/');
    });
  } catch (error) {}

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();