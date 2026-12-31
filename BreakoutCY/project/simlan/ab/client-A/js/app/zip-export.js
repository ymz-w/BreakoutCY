/* global APP */
/*
 * Small, dependency-free ZIP writer used only by the FileBridge migration
 * page. Old sim-phi-phira-lan records stored extracted files, not the original
 * archive, so the migration rebuilds a valid zip from those files.
 *
 * Deflate is used when CompressionStream supports deflate-raw; otherwise the
 * entries are stored uncompressed. The output is deterministic for the same
 * record/timestamp, which makes a retried migration resolve to the same
 * FileBridge file instead of accumulating duplicates.
 */
(function (global) {
  'use strict';

  var CRC_TABLE = null;

  function crcTable() {
    if (CRC_TABLE) return CRC_TABLE;
    var table = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    CRC_TABLE = table;
    return table;
  }

  function crc32(bytes) {
    var table = crcTable();
    var c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function utf8(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(text));
    var s = unescape(encodeURIComponent(String(text)));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  function dosDateTime(value) {
    var d = new Date(Number(value) || Date.UTC(2024, 0, 1));
    if (isNaN(d.getTime())) d = new Date(Date.UTC(2024, 0, 1));
    var year = d.getUTCFullYear();
    if (year < 1980) { year = 1980; d = new Date(Date.UTC(1980, 0, 1)); }
    if (year > 2107) { year = 2107; d = new Date(Date.UTC(2107, 11, 31, 23, 59, 58)); }
    return {
      time: ((d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >>> 1)) & 0xffff,
      date: (((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()) & 0xffff
    };
  }

  function toBytes(data) {
    if (data instanceof Blob) {
      return data.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    }
    if (data instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data));
    if (data && ArrayBuffer.isView(data)) {
      return Promise.resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    return Promise.reject(new Error('无法导出文件数据：类型不受支持'));
  }

  function deflateRaw(bytes) {
    var CS = global.CompressionStream;
    if (!CS) return Promise.resolve(null);
    try {
      var cs = new CS('deflate-raw');
      var writer = cs.writable.getWriter();
      // Start consuming while the writer is still being fed: a large file can
      // otherwise fill the stream's backpressure buffer and deadlock a write
      // that is awaited before anyone reads the readable side.
      var written = writer.write(bytes).then(function () { return writer.close(); });
      written.catch(function () { /* surfaced by the readable side below */ });
      return new Response(cs.readable).arrayBuffer().then(function (buf) {
        return written.then(function () { return new Uint8Array(buf); });
      }).catch(function () { return null; });
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  function entryBlob(bytes) {
    return new Blob([bytes]);
  }

  function makeLocalHeader(nameBytes, method, time, date, crc, compSize, rawSize) {
    var out = new Uint8Array(30 + nameBytes.length);
    var v = new DataView(out.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 0x0800, true); // UTF-8 file names
    v.setUint16(8, method, true);
    v.setUint16(10, time, true);
    v.setUint16(12, date, true);
    v.setUint32(14, crc >>> 0, true);
    v.setUint32(18, compSize >>> 0, true);
    v.setUint32(22, rawSize >>> 0, true);
    v.setUint16(26, nameBytes.length, true);
    v.setUint16(28, 0, true);
    out.set(nameBytes, 30);
    return out;
  }

  function makeCentralHeader(nameBytes, method, time, date, crc, compSize, rawSize, offset) {
    var out = new Uint8Array(46 + nameBytes.length);
    var v = new DataView(out.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, 20, true); // version made by
    v.setUint16(6, 20, true); // version needed
    v.setUint16(8, 0x0800, true);
    v.setUint16(10, method, true);
    v.setUint16(12, time, true);
    v.setUint16(14, date, true);
    v.setUint32(16, crc >>> 0, true);
    v.setUint32(20, compSize >>> 0, true);
    v.setUint32(24, rawSize >>> 0, true);
    v.setUint16(28, nameBytes.length, true);
    v.setUint16(30, 0, true); // extra length
    v.setUint16(32, 0, true); // comment length
    v.setUint16(34, 0, true); // disk number start
    v.setUint16(36, 0, true); // internal attributes
    v.setUint32(38, 0, true); // external attributes
    v.setUint32(42, offset >>> 0, true);
    out.set(nameBytes, 46);
    return out;
  }

  function fromFiles(files, opts) {
    opts = opts || {};
    files = files || [];
    if (!files.length) return Promise.reject(new Error('没有可写入 zip 的曲谱文件'));
    var stamp = dosDateTime(opts.date);
    var parts = [];
    var central = [];
    var centralSize = 0;
    var offset = 0;

    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () {
        return toBytes(f.data).then(function (raw) {
          var name = String(f.name || 'file');
          var nameBytes = utf8(name);
          if (raw.byteLength > 0xffffffff || offset > 0xffffffff) {
            throw new Error('曲谱文件过大，超出标准 ZIP 的 4GB 限制：' + name);
          }
          var crc = crc32(raw);
          return (opts.compress === false ? Promise.resolve(null) : deflateRaw(raw)).then(function (deflated) {
            var method = 0;
            var body = entryBlob(raw);
            if (deflated && deflated.byteLength < raw.byteLength) {
              method = 8;
              body = entryBlob(deflated);
            }
            var compSize = body.size;
            var rawSize = raw.byteLength;
            var local = makeLocalHeader(nameBytes, method, stamp.time, stamp.date,
              crc, compSize, rawSize);
            parts.push(local, body);
            central.push(makeCentralHeader(nameBytes, method, stamp.time, stamp.date,
              crc, compSize, rawSize, offset));
            centralSize += 46 + nameBytes.length;
            offset += local.length + compSize;
            if (central.length > 65535) throw new Error('曲谱文件数量过多，标准 ZIP 最多支持 65535 项');
          });
        });
      });
    });

    return chain.then(function () {
      if (centralSize > 0xffffffff || offset > 0xffffffff) {
        throw new Error('曲谱压缩包超过标准 ZIP 的 4GB 限制');
      }
      central.forEach(function (c) { parts.push(c); });
      var end = new Uint8Array(22);
      var v = new DataView(end.buffer);
      v.setUint32(0, 0x06054b50, true);
      v.setUint16(4, 0, true);
      v.setUint16(6, 0, true);
      v.setUint16(8, central.length, true);
      v.setUint16(10, central.length, true);
      v.setUint32(12, centralSize >>> 0, true);
      v.setUint32(16, offset >>> 0, true);
      v.setUint16(20, 0, true);
      parts.push(end);
      return new Blob(parts, { type: 'application/zip' });
    });
  }

  function fromRecord(record, opts) {
    if (!record) return Promise.reject(new Error('曲谱记录为空'));
    opts = opts || {};
    var date = opts.date || record.createdAt || Date.UTC(2024, 0, 1);
    return fromFiles(record.files || [], {
      date: date,
      compress: opts.compress
    });
  }

  var api = {
    crc32: crc32,
    fromFiles: fromFiles,
    fromRecord: fromRecord
  };
  if (global.APP) global.APP.zipExport = api;
  global.ZipExport = api;
})(window);
