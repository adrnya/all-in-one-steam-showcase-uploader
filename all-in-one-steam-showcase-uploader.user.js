// ==UserScript==
// @name         All-In-One Steam Showcase Uploader
// @namespace    https://steamcommunity.com/
// @version      0.7.0-en
// @description  Batch upload images/GIFs as Steam showcase items (Workshop / Screenshots / Artwork / Guide + experimental Video). Uses Steam Chat client channel. Supports title, description, visibility; auto-converts WebP/HEIC/AVIF/BMP.
// @icon         data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='64'%20height='64'%20viewBox='0%200%2064%2064'%3E%3Crect%20x='2'%20y='2'%20width='60'%20height='60'%20rx='14'%20fill='%2316181d'/%3E%3Cg%20fill='none'%20stroke='%235865f2'%20stroke-width='3'%20stroke-linejoin='round'%20stroke-linecap='round'%3E%3Cpath%20d='M32%2012%2050%2022v20L32%2052%2014%2042V22L32%2012Z'/%3E%3Cpath%20d='M14%2022l18%2010%2018-10'/%3E%3Cpath%20d='M32%2032v20'/%3E%3C/g%3E%3C/svg%3E
// @author       SmallRob
// @match        https://steamcommunity.com/*
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @connect      steamcommunity.com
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
    screenshot: { label: 'Screenshots', cloud: 760, consumer: 760, fileType: 5, slots: 1, kind: 'screenshot' },
    artwork: { label: 'Artwork', cloud: 767, consumer: 767, fileType: 3, slots: 1, kind: 'artwork' },
    guide: { label: 'Guide', cloud: 0, consumer: 0, fileType: 9, slots: 1, kind: 'guide' },
    video: { label: 'Video', cloud: 767, consumer: 730, fileType: 4, slots: 1, kind: 'video' },
  };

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

  function hex(bytes) {
    let s = '';
    for (const b of bytes) s += b.toString(16).padStart(2, '0');
    return s;
  }

  function groupIndex(index, size) {
    return Math.floor(index / Math.max(1, size));
  }

  function groupCount(total, size) {
    return Math.ceil(total / Math.max(1, size));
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
      NO_FILE_INPUT: 'Guide editor file input not found.',
      FILE: 'Failed to attach file to guide editor.',
      NO_SUBMIT: 'Guide submit button not found.',
      MANAGE_TIMEOUT: 'Guide management page timed out.',
      PUBLISH_TIMEOUT: 'Guide publish timed out.',
      Timeout: 'Guide upload timed out.',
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
  const GUIDE_JOB_KEY = 'ssu.guide.job';
  const GUIDE_STATE_KEY = 'ssu.guide.state';
  const GUIDE_RESULT_PREFIX = 'ssu.guide.result.';
  const IS_CHAT = /^\/chat(\/|$)/.test(location.pathname);
  const IS_GUIDE_EDIT = /^\/sharedfiles\/editguide/.test(location.pathname);
  const IS_GUIDE_MANAGE = /^\/sharedfiles\/manageguide/.test(location.pathname);
  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const modeDefs = Object.keys(TARGETS).filter((key) => key !== 'video').map((key) => ({ key, ...TARGETS[key] }));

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
    const description = target.kind === 'video' ? '' : (job.description || '');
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
          const caption = title === BLANK_TITLE ? '' : title;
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
            await link.call('PublishedFile.Update#1', [
              [1, 0, target.consumer], [2, 1, id], [15, 0, meta.w], [16, 0, meta.h],
            ], 20000);
          } catch (error) {}
          return id;
        }
        const visEnum = VISIBILITY_ENUM[visibility] || 0;
        const published = await link.send(7311, [
          [1, 0, target.cloud], [2, 2, filename], [3, 2, filename], [4, 0, target.consumer],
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
        if (target.kind === 'artwork') {
          try {
            await link.call('PublishedFile.Update#1', [
              [1, 0, target.consumer], [2, 1, id], [15, 0, meta.w], [16, 0, meta.h],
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

  // ---------- Guide showcase (experimental) ----------
  function guideDataKey(id) {
    return GUIDE_JOB_KEY + '.data.' + id;
  }

  function guideReadJob() {
    try {
      const raw = localStorage.getItem(GUIDE_JOB_KEY);
      if (!raw) return null;
      const job = JSON.parse(raw);
      job.base64 = GM_getValue(guideDataKey(job.id), '');
      return job.base64 ? job : null;
    } catch (error) {
      return null;
    }
  }

  function guideWriteResult(id, payload) {
    try {
      localStorage.setItem(GUIDE_RESULT_PREFIX + id, JSON.stringify(payload));
    } catch (error) {}
  }

  function guideReadResult(id) {
    try {
      const raw = localStorage.getItem(GUIDE_RESULT_PREFIX + id);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function guideClearJob() {
    const job = guideReadJob();
    try {
      localStorage.removeItem(GUIDE_JOB_KEY);
      localStorage.removeItem(GUIDE_STATE_KEY);
      if (job) GM_setValue(guideDataKey(job.id), '');
    } catch (error) {}
  }

  async function guideFill(job) {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const until = Date.now() + 40000;
    const pick = () => document.querySelector('#file') || document.querySelector('#file_1');
    while (Date.now() < until && !pick()) await sleep(250);
    const input = pick();
    if (!input) return { ok: false, error: 'NO_FILE_INPUT' };
    try {
      const bin = atob(job.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], job.name, { type: job.type });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (error) {
      return { ok: false, error: 'FILE' };
    }
    for (const selector of ['#agree_terms', '#ownership_check']) {
      const box = document.querySelector(selector);
      if (box) {
        box.checked = true;
        box.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    const title = document.querySelector('.titleField') || document.querySelector('#title');
    if (title) {
      title.value = job.title;
      title.dispatchEvent(new Event('input', { bubbles: true }));
    }
    try { win.v_trim = (value) => value; } catch (error) {}
    await sleep(1500);
    const link = document.querySelector('a[href="javascript:SubmitGuide();"]');
    if (link) link.click();
    else if (typeof win.SubmitGuide === 'function') win.SubmitGuide();
    else return { ok: false, error: 'NO_SUBMIT' };
    return { ok: true };
  }

  function guideManageStep() {
    const preview = document.querySelector('a[href*="preview=true"]');
    if (document.querySelector('a[href*="editguidesubsection"]')) {
      if (preview) {
        preview.click();
        return 'preview';
      }
      return 'wait';
    }
    const add = document.querySelector('a[href="javascript:AddNewSubSection()"]');
    if (add) {
      add.click();
      return 'section';
    }
    return 'wait';
  }

  function guidePublishStep() {
    const direct = document.querySelector('a[href="javascript:PublishGuide();"]');
    if (direct) {
      direct.click();
      return true;
    }
    const green = Array.from(document.querySelectorAll('a.btn_green_white_innerfade'))
      .find((node) => /publish/i.test(node.textContent || ''));
    if (green) {
      green.click();
      return true;
    }
    return false;
  }

  async function runGuideWorker() {
    let state = null;
    try {
      state = JSON.parse(localStorage.getItem(GUIDE_STATE_KEY) || 'null');
    } catch (error) {}
    const job = guideReadJob();
    if (!job || !job.id) return;
    if (!state || state.id !== job.id) state = { id: job.id, phase: 'start', at: Date.now() };
    if (Date.now() - (state.at || 0) > 10 * 60 * 1000) {
      guideClearJob();
      return;
    }
    const save = () => {
      try { localStorage.setItem(GUIDE_STATE_KEY, JSON.stringify(state)); } catch (error) {}
    };
    const finish = (payload) => {
      guideWriteResult(job.id, payload);
      guideClearJob();
    };

    if (IS_GUIDE_EDIT && state.phase === 'start') {
      const result = await guideFill(job);
      if (!result.ok) return finish({ ok: false, error: result.error });
      state.phase = 'submitted';
      save();
      return;
    }
    if (IS_GUIDE_MANAGE && state.phase === 'submitted') {
      for (let i = 0; i < 25; i++) {
        const step = guideManageStep();
        if (step === 'preview') {
          state.phase = 'preview';
          save();
          return;
        }
        if (step === 'section') state.phase = 'section';
        save();
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      return finish({ ok: false, error: 'MANAGE_TIMEOUT' });
    }
    if (location.search.includes('preview=true') && (state.phase === 'preview' || state.phase === 'section')) {
      for (let i = 0; i < 30; i++) {
        if (guidePublishStep()) {
          state.phase = 'published';
          save();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      return finish({ ok: false, error: 'PUBLISH_TIMEOUT' });
    }
    if (/\/sharedfiles\/filedetails\//.test(location.pathname) && location.search.includes('id=') && state.phase === 'published') {
      const match = location.search.match(/[?&]id=(\d+)/);
      if (match) return finish({ ok: true, id: match[1], url: location.href });
    }
  }

  // ---------- Panel UI ----------
  const state = {
    mode: 'workshop',
    titleMode: 'filename',
    titleText: '',
    description: '',
    visibility: 'public',
    items: [],
    busy: false,
    paused: false,
    account: '',
    accountName: '',
    avatar: '',
  };

  function loadPrefs() {
    try {
      const saved = JSON.parse(GM_getValue(STATE_KEY, '{}') || '{}');
      if (TARGETS[saved.mode]) state.mode = saved.mode;
      if (['blank', 'filename'].includes(saved.titleMode)) state.titleMode = saved.titleMode;
      else state.titleMode = 'filename';
      if (typeof saved.titleText === 'string') state.titleText = saved.titleText;
      if (typeof saved.description === 'string') state.description = saved.description;
      if (['public', 'friends', 'private'].includes(saved.visibility)) state.visibility = saved.visibility;
    } catch (error) {}
  }

  function savePrefs() {
    try {
      GM_setValue(STATE_KEY, JSON.stringify({
        mode: state.mode, titleMode: state.titleMode, titleText: state.titleText,
        description: state.description, visibility: state.visibility,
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
  position: fixed; right: 18px; bottom: 18px; width: 360px; z-index: 2147483000;
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
  color: #e6e8ee; background: #16181d;
  border: 1px solid #2a2f3a; border-radius: 12px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, .4); overflow: hidden;
  max-height: calc(100vh - 36px); display: flex; flex-direction: column;
}
.panel.collapsed .body, .panel.collapsed .foot, .panel.collapsed .status, .panel.collapsed .summary { display: none; }
.panel.collapsed { max-height: none; }
.head {
  display: flex; align-items: center; gap: 8px; padding: 10px 14px;
  border-bottom: 1px solid #2a2f3a; flex: none;
  cursor: grab; user-select: none; touch-action: none;
}
.panel.dragging .head { cursor: grabbing; }
.title { font-weight: 600; color: #fff; letter-spacing: .2px; flex: 1; font-size: 13px; }
.title small { display: block; font-weight: 400; font-size: 11px; color: #8b93a7; margin-top: 2px; }
.iconbtn {
  width: 26px; height: 26px; border: 0; border-radius: 6px; cursor: pointer;
  background: transparent; color: #8b93a7; display: grid; place-items: center;
}
.iconbtn:hover { background: #232732; color: #e6e8ee; }
.body { padding: 12px 14px 6px; overflow-y: auto; flex: 1; }
.body::-webkit-scrollbar { width: 6px; }
.body::-webkit-scrollbar-thumb { background: #2a2f3a; border-radius: 3px; }
.row { display: flex; gap: 6px; align-items: center; margin-bottom: 8px; }
.modes { display: flex; gap: 4px; margin-bottom: 10px; }
.mode {
  flex: 1; min-width: 0; padding: 6px 2px; border-radius: 6px; border: 1px solid #2a2f3a;
  background: #1e2128; color: #8b93a7; font-size: 11px; cursor: pointer;
  transition: background .12s, color .12s, border-color .12s;
  text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.mode:hover:not(:disabled) { color: #e6e8ee; border-color: #3a4150; }
.mode[aria-pressed="true"] { background: #5865f2; color: #fff; border-color: #5865f2; }
.mode:disabled { opacity: .45; cursor: default; }
.pill-row { display: flex; justify-content: center; margin: -4px 0 10px; }
.pill-mode {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 4px 12px; border-radius: 999px; border: 1px dashed #3a4150;
  background: #1e2128; color: #8b93a7; font-size: 11px; cursor: pointer;
  transition: background .12s, color .12s, border-color .12s;
}
.pill-mode small { font-size: 9px; text-transform: uppercase; letter-spacing: .5px; opacity: .7; }
.pill-mode:hover:not(:disabled) { color: #e6e8ee; border-color: #5865f2; }
.pill-mode[aria-pressed="true"] { background: #5865f2; color: #fff; border-color: #5865f2; border-style: solid; }
.pill-mode:disabled { opacity: .45; cursor: default; }
.acct { font-size: 11px; color: #8b93a7; display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.acct img { width: 16px; height: 16px; border-radius: 4px; }
.acct b { color: #e6e8ee; font-weight: 600; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: #4b5263; }
.dot.on { background: #4ade80; }
.drop {
  border: 1px dashed #3a4150; border-radius: 8px; padding: 16px 10px;
  text-align: center; color: #8b93a7; cursor: pointer; margin-bottom: 10px; font-size: 12px;
  transition: border-color .12s, background .12s;
}
.drop:hover, .drop.over { border-color: #5865f2; background: rgba(88, 101, 242, .08); color: #e6e8ee; }
.drop b { color: #e6e8ee; }
.list { list-style: none; margin: 0 0 10px; padding: 0 2px 0 0; max-height: 200px; overflow-y: auto; }
.list::-webkit-scrollbar { width: 6px; }
.list::-webkit-scrollbar-thumb { background: #2a2f3a; border-radius: 3px; }
.item { display: flex; gap: 8px; padding: 6px; border-radius: 8px; background: #1e2128; margin-bottom: 5px; align-items: center; }
.item.group-start { border-top: 1px solid #5865f2; }
.item.ok { background: rgba(74, 222, 128, .08); }
.item.bad { background: rgba(248, 113, 113, .08); }
.item img.thumb { width: 40px; height: 40px; object-fit: cover; border-radius: 6px; background: #0e1014; flex: none; }
.meta { flex: 1; min-width: 0; }
.meta .name { font-size: 12px; color: #e6e8ee; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.meta .sub { font-size: 11px; color: #8b93a7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
.bar { height: 3px; border-radius: 2px; background: #2a2f3a; margin-top: 5px; overflow: hidden; }
.bar > i { display: block; height: 100%; width: 0; background: #5865f2; transition: width .2s; }
.x { border: 0; background: none; color: #8b93a7; cursor: pointer; font-size: 16px; padding: 2px 6px; line-height: 1; border-radius: 4px; }
.x:hover { color: #f87171; background: rgba(248, 113, 113, .1); }
.open-link {
  display: inline-flex; align-items: center; justify-content: center;
  padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 500;
  background: #1e2128; color: #5865f2; border: 1px solid #2a2f3a;
  text-decoration: none; cursor: pointer; flex: none; white-space: nowrap;
}
.open-link:hover { background: #5865f2; color: #fff; border-color: #5865f2; }
.spinner {
  width: 12px; height: 12px; border: 2px solid rgba(255, 255, 255, .15);
  border-top-color: #5865f2; border-radius: 50%;
  animation: ssu-spin .8s linear infinite; flex: none;
}
@keyframes ssu-spin { to { transform: rotate(360deg); } }
.titlemode { display: flex; gap: 4px; margin-bottom: 10px; }
.titlemode button {
  flex: 1; font-size: 11px; padding: 5px 0; border-radius: 6px; cursor: pointer;
  background: #1e2128; color: #8b93a7; border: 1px solid #2a2f3a;
}
.titlemode button:hover:not(:disabled) { color: #e6e8ee; border-color: #3a4150; }
.titlemode button[aria-pressed="true"] { background: #5865f2; color: #fff; border-color: #5865f2; }
.field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
.field-label { font-size: 11px; color: #8b93a7; font-weight: 500; }
.field-row { display: flex; gap: 6px; align-items: center; }
.text-input {
  flex: 1; background: #1e2128; border: 1px solid #2a2f3a;
  color: #e6e8ee; border-radius: 6px; padding: 6px 8px; font-size: 12px;
  font-family: inherit;
}
.text-input:focus { outline: none; border-color: #5865f2; }
.text-input::placeholder { color: #5c6370; }
textarea.text-input { resize: vertical; min-height: 44px; }
.vis-buttons { display: flex; gap: 4px; }
.vis-buttons button {
  flex: 1; padding: 5px 0; font-size: 11px; border-radius: 6px;
  border: 1px solid #2a2f3a; background: #1e2128; color: #8b93a7;
  cursor: pointer;
}
.vis-buttons button:hover:not(:disabled) { color: #e6e8ee; border-color: #3a4150; }
.vis-buttons button[aria-pressed="true"] { background: #5865f2; color: #fff; border-color: #5865f2; }
.summary {
  padding: 6px 14px; font-size: 11px; color: #8b93a7;
  border-top: 1px solid #2a2f3a; flex: none; display: none;
}
.foot { display: flex; gap: 6px; padding: 10px 14px 12px; flex: none; border-top: 1px solid #2a2f3a; }
.primary {
  flex: 1; border: 0; border-radius: 8px; padding: 9px 0; font-size: 13px; font-weight: 600; cursor: pointer;
  background: #5865f2; color: #fff; transition: background .12s;
}
.primary:hover:not(:disabled) { background: #6b76f5; }
.primary:disabled { background: #232732; color: #5c6370; cursor: default; }
.ghost {
  border: 1px solid #2a2f3a; background: #1e2128; color: #8b93a7;
  border-radius: 8px; padding: 9px 12px; font-size: 12px; cursor: pointer;
}
.ghost:hover:not(:disabled) { color: #e6e8ee; border-color: #3a4150; }
.ghost:disabled { opacity: .45; cursor: default; }
.status { padding: 8px 14px 10px; font-size: 11px; color: #8b93a7; min-height: 14px; flex: none; border-top: 1px solid #2a2f3a; }
.status.err { color: #f87171; }
.link { color: #5865f2; text-decoration: none; }
.link:hover { text-decoration: underline; }
@media (prefers-color-scheme: light) {
  .panel { background: #f7f8fa; color: #1f2329; border-color: #d8dce5; }
  .head, .foot, .status, .summary { border-color: #d8dce5; }
  .title { color: #1f2329; }
  .title small, .field-label, .acct, .meta .sub, .status, .summary { color: #6b7280; }
  .mode, .titlemode button, .vis-buttons button, .ghost, .text-input, .open-link, .pill-mode {
    background: #fff; color: #374151; border-color: #d8dce5;
  }
  .pill-mode:hover:not(:disabled) { color: #1f2329; border-color: #5865f2; }
  .open-link { color: #5865f2; }
  .open-link:hover { background: #5865f2; color: #fff; }
  .item { background: #eef1f6; }
  .item img.thumb { background: #d8dce5; }
  .drop { border-color: #c4c9d4; color: #6b7280; }
  .acct b { color: #1f2329; }
  .meta .name { color: #1f2329; }
  .bar { background: #d8dce5; }
  .iconbtn:hover { background: #e5e7eb; color: #1f2329; }
}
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

  function buildPanel() {
    if (document.getElementById(PANEL_ID)) return null;
    const host = document.createElement('div');
    host.id = PANEL_ID;
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    const panel = el('div', 'panel');

    const head = el('div', 'head');
    const titleWrap = el('div', 'title');
    titleWrap.append(document.createTextNode('Steam Showcase Uploader'));
    const sub = el('small', '', 'All-in-one · Steam CM channel');
    titleWrap.append(sub);
    const collapse = el('button', 'iconbtn');
    collapse.title = 'Collapse';
    collapse.append(svgIcon('M3 8h10'));
    head.append(titleWrap, collapse);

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

    const pillRow = el('div', 'pill-row');
    const videoButton = el('button', 'pill-mode');
    videoButton.type = 'button';
    videoButton.dataset.mode = 'video';
    videoButton.append(document.createTextNode('Video'));
    videoButton.append(el('small', '', 'experimental'));
    pillRow.append(videoButton);

    const drop = el('div', 'drop');
    drop.append(document.createTextNode('Drag images here, or '));
    drop.append(el('b', '', 'click to select'));
    drop.append(el('br'));
    const hint = el('span', '', 'GIF / PNG / JPG / WebP / HEIC / AVIF / BMP, max 5 MB each');
    hint.style.fontSize = '11px';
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

    const titleMode = el('div', 'titlemode');
    const filenameButton = el('button', '', 'Filename');
    filenameButton.type = 'button';
    filenameButton.dataset.title = 'filename';
    const hideTitleButton = el('button', '', 'Hide title');
    hideTitleButton.type = 'button';
    hideTitleButton.dataset.title = 'blank';
    titleMode.append(filenameButton, hideTitleButton);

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

    const summary = el('div', 'summary');

    const foot = el('div', 'foot');
    const uploadButton = el('button', 'primary', 'Start Upload');
    const clearButton = el('button', 'ghost', 'Clear');
    foot.append(uploadButton, clearButton);

    const status = el('div', 'status', '');
    body.append(account, modes, pillRow, drop, list, titleSection, titleMode, descSection, visSection);
    panel.append(head, body, summary, foot, status);
    root.append(style, panel, fileInput);
    document.documentElement.append(host);

    collapse.addEventListener('click', () => {
      panel.classList.toggle('collapsed');
      requestAnimationFrame(() => constrainPanel());
    });
    return {
      host, panel, head, drop, fileInput, list, modeButtons, videoButton,
      titleSection, titleInput, titleMode, filenameButton, hideTitleButton,
      visSection, visButtons, descSection, descInput,
      summary, uploadButton, clearButton, status, account, dot, accountText,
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
    const showVis = (kind !== 'guide');
    ui.descSection.style.display = showDesc ? '' : 'none';
    ui.visSection.style.display = showVis ? '' : 'none';
  }

  function renderModes() {
    for (const button of ui.modeButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
      button.disabled = state.busy;
    }
    ui.videoButton.setAttribute('aria-pressed', String(state.mode === 'video'));
    ui.videoButton.disabled = state.busy;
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

  function renderList() {
    ui.list.replaceChildren();
    const slots = TARGETS[state.mode].slots;
    state.items.forEach((item, index) => {
      const li = el('li', 'item');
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
  }

  function setStatus(text, isError) {
    ui.status.textContent = text || '';
    ui.status.className = 'status' + (isError ? ' err' : '');
  }

  async function detectAccount() {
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
      };
      state.items.push(item);
      void prepareItem(item);
    }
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

  function fileToBase64(file) {
    return file.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    });
  }

  async function runQueue() {
    if (state.busy) {
      state.paused = true;
      abortActiveRequest();
      setStatus('Paused');
      refreshControls();
      return;
    }
    const todo = state.items.filter((item) => item.status !== 'ok');
    if (!todo.length) return;
    state.busy = true;
    state.paused = false;
    refreshControls();

    const target = TARGETS[state.mode];
    let index = 0;
    try {
      if (target.kind === 'guide') {
        await runGuideQueue(todo);
        return;
      }
      const steamid = await waitAccount(20000);
      if (!steamid) throw makeError('STEAM_LOGIN', 'Please sign in to Steam Chat first');
      state.account = steamid;
      await detectAccount();
      for (const item of todo) {
        if (state.paused) break;
        index += 1;
        item.status = 'busy';
        item.progress = 0;
        renderList();
        try {
          const raw = new Uint8Array(await item.file.arrayBuffer());
          if (raw.length > MAX_BYTES) throw makeError('TOO_BIG', 'File exceeds 5 MB');
          const kind = imageKind(raw);
          if (!kind) throw makeError('BAD_FILE', 'Not GIF / PNG / JPG');
          const bytes = kind === 'gif' ? patchGifTail(raw) : raw;
          const sha = await sha1Hex(bytes);
          const ext = kind === 'jpg' ? 'jpg' : kind;
          const id = await publishOne({
            target,
            steamid,
            bytes,
            sha,
            ext,
            title: titleFor(state.titleMode, index, item.file.name, state.titleText),
            description: state.description,
            visibility: state.visibility,
            onStage(text, ratio) {
              item.detail = text;
              item.progress = Math.min(0.98, ratio);
              renderList();
            },
          });
          item.status = 'ok';
          item.id = id;
          item.progress = 1;
          item.detail = 'Published · ' + id;
          renderList();
        } catch (error) {
          if (error.code === 'CLOUD_TIMEOUT' || error.code === 'CM_DISCONNECTED') {
            item.status = 'new';
            item.detail = friendlyError(error);
          } else {
            item.status = 'bad';
            item.detail = friendlyError(error);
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
    } catch (error) {
      setStatus(friendlyError(error), true);
    } finally {
      state.busy = false;
      state.paused = false;
      refreshControls();
    }
  }

  async function runGuideQueue(todo) {
    for (const item of todo) {
      if (state.paused) break;
      item.status = 'busy';
      item.detail = 'Preparing guide editor...';
      renderList();
      const raw = new Uint8Array(await item.file.arrayBuffer());
      if (raw.length > MAX_BYTES) {
        item.status = 'bad';
        item.detail = 'File is larger than 5 MB.';
        renderList();
        continue;
      }
      const kind = imageKind(raw);
      if (!kind) {
        item.status = 'bad';
        item.detail = 'Unsupported file format.';
        renderList();
        continue;
      }
      const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      const base64 = await fileToBase64(item.file);
      GM_setValue(guideDataKey(id), base64);
      const job = {
        id,
        name: item.file.name,
        type: item.file.type || 'image/gif',
        title: titleFor(state.titleMode, 1, item.file.name, state.titleText),
      };
      localStorage.setItem(GUIDE_JOB_KEY, JSON.stringify(job));
      localStorage.removeItem(GUIDE_STATE_KEY);
      openTab('https://steamcommunity.com/sharedfiles/editguide/?appid=760');
      item.detail = 'Waiting for guide editor...';
      renderList();
      const until = Date.now() + 180000;
      let result = null;
      while (Date.now() < until) {
        if (state.paused) break;
        result = guideReadResult(id);
        if (result) break;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      if (result && result.ok) {
        item.status = 'ok';
        item.id = result.id;
        item.progress = 1;
        item.detail = 'Guide published · ' + result.id;
      } else {
        item.status = 'bad';
        const errCode = result ? result.error : 'Timeout';
        item.detail = friendlyError({ code: errCode, message: errCode });
      }
      try { localStorage.removeItem(GUIDE_RESULT_PREFIX + id); } catch (error) {}
      try { GM_setValue(guideDataKey(id), ''); } catch (error) {}
      renderList();
    }
    const ok = state.items.filter((item) => item.status === 'ok').length;
    setStatus(ok ? 'Done: ' + ok + ' guide(s)' : '');
  }

  function bindPanel() {
    ui = buildPanel();
    if (!ui) return;
    applyPanelPos();
    bindDrag();
    for (const button of ui.modeButtons) {
      button.addEventListener('click', () => {
        if (state.busy) return;
        state.mode = button.dataset.mode;
        savePrefs();
        renderList();
        refreshControls();
      });
    }
    ui.videoButton.addEventListener('click', () => {
      if (state.busy) return;
      state.mode = 'video';
      savePrefs();
      renderList();
      refreshControls();
    });
    ui.titleInput.addEventListener('input', () => {
      state.titleText = ui.titleInput.value;
      savePrefs();
      renderTitleFields();
    });
    ui.filenameButton.addEventListener('click', () => {
      if (state.busy) return;
      state.titleText = '';
      state.titleMode = 'filename';
      ui.titleInput.value = '';
      savePrefs();
      renderTitleFields();
    });
    ui.hideTitleButton.addEventListener('click', () => {
      if (state.busy) return;
      state.titleText = '';
      state.titleMode = 'blank';
      ui.titleInput.value = '';
      savePrefs();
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
    ui.descInput.addEventListener('input', () => {
      state.description = ui.descInput.value;
      savePrefs();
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
    setInterval(() => { void detectAccount(); }, 15000);
    state.mode = TARGETS[state.mode] ? state.mode : 'workshop';
    renderModes();
    renderList();
    renderAccount();
    refreshControls();
    void detectAccount();
  }

  function init() {
    loadPrefs();
    if (IS_CHAT) {
      bindPanel();
      return;
    }
    if (IS_GUIDE_EDIT || IS_GUIDE_MANAGE || location.pathname.startsWith('/sharedfiles/filedetails/')) {
      void runGuideWorker();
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