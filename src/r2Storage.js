const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const TOKEN_RE = /^[a-f0-9]{32}$/;

function sanitizeFilename(name) {
  const leaf = String(name || 'file').split(/[/\\]/).pop() || 'file';
  const base = leaf.replace(/[\r\n\0]/g, '');
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'file';
}

function encodeContentDisposition(filename) {
  const leaf = String(filename || 'file').split(/[/\\]/).pop() || 'file';
  const clean = leaf.replace(/[\r\n\0]/g, '');
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  const encoded = encodeURIComponent(clean).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function streamToBuffer(body) {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body && typeof body.transformToByteArray === 'function') {
    return Buffer.from(await body.transformToByteArray());
  }
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function toNodeReadable(body) {
  if (body instanceof Readable) return body;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    return Readable.from(Buffer.from(body));
  }
  if (body && typeof body.transformToWebStream === 'function') {
    return Readable.fromWeb(body.transformToWebStream());
  }
  if (body && typeof body.getReader === 'function') {
    return Readable.fromWeb(body);
  }
  return Readable.from(body);
}

function normalizeEndpoint(rawEndpoint, accountId) {
  const trimmed = String(rawEndpoint || '').trim().replace(/\/+$/, '');
  if (trimmed) {
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  }
  if (accountId) {
    return `https://${String(accountId).trim()}.r2.cloudflarestorage.com`;
  }
  return '';
}

function inferRegionFromEndpoint(endpoint) {
  const b2Match = String(endpoint || '').match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
  if (b2Match) return b2Match[1].toLowerCase();
  return 'auto';
}

function resolveS3Config(options = {}) {
  const bucket = (
    options.bucket ||
    process.env.B2_BUCKET ||
    process.env.S3_BUCKET ||
    process.env.R2_BUCKET ||
    ''
  ).trim();

  const accessKeyId = (
    options.accessKeyId ||
    process.env.B2_KEY_ID ||
    process.env.S3_ACCESS_KEY_ID ||
    process.env.R2_ACCESS_KEY_ID ||
    ''
  ).trim();

  const secretAccessKey = (
    options.secretAccessKey ||
    process.env.B2_APPLICATION_KEY ||
    process.env.S3_SECRET_ACCESS_KEY ||
    process.env.R2_SECRET_ACCESS_KEY ||
    ''
  ).trim();

  const accountId = (options.accountId || process.env.R2_ACCOUNT_ID || '').trim();
  const rawEndpoint = options.endpoint
    ? options.endpoint
    : options.accountId
      ? ''
      : (process.env.B2_ENDPOINT || process.env.S3_ENDPOINT || process.env.R2_ENDPOINT);
  const endpoint = normalizeEndpoint(rawEndpoint, accountId);

  const region = (
    options.region ||
    (options.endpoint || options.accountId
      ? ''
      : (process.env.B2_REGION || process.env.S3_REGION || process.env.R2_REGION)) ||
    inferRegionFromEndpoint(endpoint)
  ).trim();

  const isB2 = /backblazeb2\.com/i.test(endpoint);
  const isR2 = /r2\.cloudflarestorage\.com/i.test(endpoint);
  const forcePathStyle =
    options.forcePathStyle ??
    (process.env.S3_FORCE_PATH_STYLE === 'true' || isB2);

  const driver = isB2 ? 'b2' : isR2 ? 'r2' : 's3';

  return {
    driver,
    bucket,
    accessKeyId,
    secretAccessKey,
    endpoint,
    region,
    forcePathStyle,
  };
}

function hasR2Config() {
  const cfg = resolveS3Config();
  return Boolean(cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey && cfg.endpoint);
}

function createR2Storage(baseDir, r2Options = {}) {
  const rootDir = path.resolve(baseDir);
  const tmpDir = path.join(rootDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });

  const cfg = resolveS3Config(r2Options);
  const bucket = cfg.bucket;

  const client =
    r2Options.s3Client ||
    new S3Client({
      region: cfg.region,
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });

  const signGetUrl = r2Options.getSignedUrlFn || getSignedUrl;
  const usageCacheTtlMs = r2Options.usageCacheTtlMs ?? 5 * 60 * 1000;
  const knownPrefixes = new Map();
  let cachedR2Bytes = null;
  let cachedR2UpdatedAt = 0;
  let inFlightUsageRefresh = null;

  const uploadObject =
    r2Options.uploadFn ||
    (async ({ Key, Body, ContentType }) => {
      const uploader = new Upload({
        client,
        params: { Bucket: bucket, Key, Body, ContentType },
      });
      await uploader.done();
    });

  function adjustCachedBytes(delta) {
    if (cachedR2Bytes !== null) {
      cachedR2Bytes = Math.max(0, cachedR2Bytes + delta);
    }
  }

  async function removeTempFiles(files) {
    if (!Array.isArray(files)) return;
    await Promise.all(
      files.map(async (file) => {
        if (!file || !file.path) return;
        try {
          await fsp.unlink(file.path);
        } catch (err) {
          if (err.code !== 'ENOENT') {
            console.warn(`Could not remove temp file ${file.path}:`, err.message);
          }
        }
      })
    );
  }

  async function putJson(key, data) {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: JSON.stringify(data, null, 2),
        ContentType: 'application/json',
      })
    );
  }

  async function getJson(key) {
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const buf = await streamToBuffer(res.Body);
      return JSON.parse(buf.toString('utf8'));
    } catch (err) {
      if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  async function listObjects(prefix) {
    const items = [];
    let continuationToken;
    do {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );
      if (Array.isArray(res.Contents)) {
        items.push(...res.Contents);
      }
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);
    return items;
  }

  async function deleteKeys(keys) {
    const uniqueKeys = [...new Set((keys || []).filter(Boolean))];
    if (uniqueKeys.length === 0) return 0;

    for (let i = 0; i < uniqueKeys.length; i += 1000) {
      const chunk = uniqueKeys.slice(i, i + 1000).map((Key) => ({ Key }));
      await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: chunk, Quiet: true },
        })
      );
    }
    return uniqueKeys.length;
  }

  async function deletePrefix(prefix) {
    const objects = await listObjects(prefix);
    if (objects.length === 0) return 0;
    return deleteKeys(objects.map((obj) => obj.Key));
  }

  async function deleteGroupPrefix(prefix, extractMetaKeys) {
    const tracked = knownPrefixes.get(prefix);
    if (tracked) {
      knownPrefixes.delete(prefix);
      adjustCachedBytes(-tracked.bytes);
      return deleteKeys(tracked.keys);
    }

    const meta = await getJson(`${prefix}meta.json`).catch(() => null);
    if (meta) {
      const keys = extractMetaKeys(meta);
      adjustCachedBytes(-(Number(meta.totalBytes || meta.size) || 0));
      return deleteKeys(keys);
    }

    return deletePrefix(prefix);
  }

  async function getObjectStream(key) {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return toNodeReadable(res.Body);
  }

  async function getObjectBuffer(key) {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return streamToBuffer(res.Body);
  }

  async function saveStagedFile(file, ttlHours = 2) {
    const id = crypto.randomBytes(16).toString('hex');
    const prefix = `staged/${id}/`;
    const storedName = sanitizeFilename(file.originalname);
    const key = `${prefix}${storedName}`;
    const createdAt = Date.now();
    const expiresAt = createdAt + ttlHours * 60 * 60 * 1000;

    try {
      const bodyStream = fs.createReadStream(file.path);
      await uploadObject({
        Key: key,
        Body: bodyStream,
        ContentType: file.mimetype || 'application/octet-stream',
      });

      const meta = {
        id,
        originalname: file.originalname,
        storedName,
        key,
        size: file.size,
        mimetype: file.mimetype || 'application/octet-stream',
        createdAt,
        expiresAt,
      };
      await putJson(`${prefix}meta.json`, meta);
      knownPrefixes.set(prefix, {
        keys: [key, `${prefix}meta.json`],
        bytes: Number(file.size) || 0,
      });
      adjustCachedBytes(Number(file.size) || 0);
      return meta;
    } catch (err) {
      knownPrefixes.delete(prefix);
      await deletePrefix(prefix).catch(() => {});
      throw err;
    } finally {
      await removeTempFiles([file]);
    }
  }

  async function deleteStagedFile(id) {
    if (!TOKEN_RE.test(String(id || ''))) return false;
    const prefix = `staged/${id}/`;
    const count = await deleteGroupPrefix(prefix, (meta) => [
      meta.key || `${prefix}${path.basename(meta.storedName || '')}`,
      `${prefix}meta.json`,
    ]);
    return count > 0;
  }

  async function deleteStagedFiles(ids) {
    if (!Array.isArray(ids)) return;
    await Promise.all(ids.map((id) => deleteStagedFile(id)));
  }

  async function getStagedFiles(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const results = [];

    for (const rawId of ids) {
      const id = String(rawId || '').trim();
      if (!TOKEN_RE.test(id)) {
        const err = new Error('One or more uploaded files are invalid or expired.');
        err.code = 'STAGED_NOT_FOUND';
        throw err;
      }

      const meta = await getJson(`staged/${id}/meta.json`);
      if (!meta) {
        const err = new Error('One or more uploaded files are no longer available. Please re-upload.');
        err.code = 'STAGED_NOT_FOUND';
        throw err;
      }

      if (typeof meta.expiresAt !== 'number' || Date.now() > meta.expiresAt) {
        await deleteStagedFile(id);
        const err = new Error('One or more uploaded files expired. Please re-upload.');
        err.code = 'STAGED_NOT_FOUND';
        throw err;
      }

      results.push({
        id: meta.id,
        originalname: meta.originalname,
        storedName: meta.storedName,
        key: meta.key,
        size: meta.size,
        mimetype: meta.mimetype,
        getStream: () => getObjectStream(meta.key),
        getBuffer: () => getObjectBuffer(meta.key),
      });
    }

    return results;
  }

  async function saveBatch({ files, subject, ttlHours = 24, preserveSource = false }) {
    const token = crypto.randomBytes(16).toString('hex');
    const prefix = `batches/${token}/`;
    const createdAt = Date.now();
    const expiresAt = createdAt + ttlHours * 60 * 60 * 1000;
    const savedFiles = [];

    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const fileId = `${i + 1}`;
        const storedName = `${fileId}-${sanitizeFilename(file.originalname)}`;
        const destKey = `${prefix}files/${storedName}`;

        if (file.key) {
          // Server-side copy inside R2 when file was pre-staged.
          await client.send(
            new CopyObjectCommand({
              Bucket: bucket,
              CopySource: `${bucket}/${encodeURIComponent(file.key).replace(/%2F/g, '/')}`,
              Key: destKey,
            })
          );
        } else if (file.path) {
          await uploadObject({
            Key: destKey,
            Body: fs.createReadStream(file.path),
            ContentType: file.mimetype || 'application/octet-stream',
          });
          if (!preserveSource) {
            await removeTempFiles([file]);
          }
        } else if (file.buffer) {
          await uploadObject({
            Key: destKey,
            Body: file.buffer,
            ContentType: file.mimetype || 'application/octet-stream',
          });
        }

        savedFiles.push({
          id: fileId,
          originalname: file.originalname,
          storedName,
          key: destKey,
          size: file.size,
          mimetype: file.mimetype || 'application/octet-stream',
        });
      }

      const totalBytes = savedFiles.reduce((sum, f) => sum + f.size, 0);
      const cleanSubject = String(subject || '')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 200);

      const meta = {
        token,
        subject: cleanSubject || 'Files sent via OxySend',
        createdAt,
        expiresAt,
        totalBytes,
        files: savedFiles,
      };

      await putJson(`${prefix}meta.json`, meta);
      knownPrefixes.set(prefix, {
        keys: [...savedFiles.map((f) => f.key), `${prefix}meta.json`],
        bytes: totalBytes,
      });
      adjustCachedBytes(totalBytes);
      return meta;
    } catch (err) {
      knownPrefixes.delete(prefix);
      await deletePrefix(prefix).catch(() => {});
      throw err;
    }
  }

  async function deleteBatch(token) {
    if (!TOKEN_RE.test(String(token || ''))) return;
    const prefix = `batches/${token}/`;
    await deleteGroupPrefix(prefix, (meta) => [
      ...(Array.isArray(meta.files) ? meta.files.map((f) => f.key).filter(Boolean) : []),
      `${prefix}meta.json`,
    ]);
  }

  async function getBatch(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    const meta = await getJson(`batches/${token}/meta.json`);
    if (!meta) return null;
    if (typeof meta.expiresAt !== 'number' || Date.now() > meta.expiresAt) {
      await deleteBatch(token);
      return null;
    }
    return meta;
  }

  async function getBatchFileStream(batch, file) {
    const key = file.key || `batches/${batch.token}/files/${path.basename(file.storedName)}`;
    return getObjectStream(key);
  }

  async function getBatchFileDownload(batch, file) {
    const key = file.key || `batches/${batch.token}/files/${path.basename(file.storedName)}`;
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: encodeContentDisposition(file.originalname),
    });
    const url = await signGetUrl(client, command, { expiresIn: 300 });
    return { type: 'redirect', url };
  }

  async function refreshR2UsageBytes() {
    if (inFlightUsageRefresh) return inFlightUsageRefresh;

    inFlightUsageRefresh = (async () => {
      try {
        const [stagedObjs, batchObjs] = await Promise.all([
          listObjects('staged/'),
          listObjects('batches/'),
        ]);
        const r2Bytes = [...stagedObjs, ...batchObjs].reduce(
          (sum, obj) => sum + (Number(obj.Size) || 0),
          0
        );
        cachedR2Bytes = r2Bytes;
        cachedR2UpdatedAt = Date.now();
        return r2Bytes;
      } catch (err) {
        console.warn('Could not refresh cloud storage usage:', err.message);
        return cachedR2Bytes ?? 0;
      } finally {
        inFlightUsageRefresh = null;
      }
    })();

    return inFlightUsageRefresh;
  }

  async function getStorageUsageBytes(usageOptions = {}) {
    let localTmpBytes = 0;
    try {
      const tmpEntries = await fsp.readdir(tmpDir, { withFileTypes: true });
      for (const entry of tmpEntries) {
        if (!entry.isFile()) continue;
        const stat = await fsp.stat(path.join(tmpDir, entry.name)).catch(() => null);
        if (stat) localTmpBytes += stat.size;
      }
    } catch {
      // Ignore missing tmp dir.
    }

    if (usageOptions.allowStale) {
      return localTmpBytes + (cachedR2Bytes ?? 0);
    }

    const cacheFresh =
      usageCacheTtlMs > 0 &&
      cachedR2Bytes !== null &&
      Date.now() - cachedR2UpdatedAt < usageCacheTtlMs;

    if (cacheFresh) {
      return localTmpBytes + cachedR2Bytes;
    }

    const r2Bytes = await refreshR2UsageBytes();
    return localTmpBytes + r2Bytes;
  }

  async function cleanupExpiredPrefix(prefix, now) {
    let removed = 0;
    let objs;
    try {
      objs = await listObjects(prefix);
    } catch (err) {
      console.warn(`Could not list ${prefix} during cleanup:`, err.message);
      return 0;
    }

    const groups = new Map();

    for (const obj of objs) {
      const parts = String(obj.Key || '').split('/');
      if (parts.length < 3) continue;
      const id = parts[1];
      if (!groups.has(id)) {
        groups.set(id, { hasMeta: false, latestModified: 0, keys: [] });
      }
      const group = groups.get(id);
      group.keys.push(obj.Key);
      if (parts[2] === 'meta.json') group.hasMeta = true;
      const mtime = obj.LastModified ? new Date(obj.LastModified).getTime() : 0;
      if (mtime > group.latestModified) group.latestModified = mtime;
    }

    for (const [id, info] of groups.entries()) {
      const groupPrefix = `${prefix}${id}/`;
      if (info.hasMeta) {
        const meta = await getJson(`${groupPrefix}meta.json`).catch(() => null);
        if (!meta || typeof meta.expiresAt !== 'number' || now > meta.expiresAt) {
          knownPrefixes.delete(groupPrefix);
          await deleteKeys(info.keys);
          adjustCachedBytes(-(Number(meta?.totalBytes || meta?.size) || 0));
          removed += 1;
        }
      } else if (info.latestModified && now - info.latestModified > 60 * 60 * 1000) {
        knownPrefixes.delete(groupPrefix);
        await deleteKeys(info.keys);
        removed += 1;
      }
    }

    return removed;
  }

  async function cleanupExpiredBatches() {
    const now = Date.now();
    const [removedBatches, removedStaged] = await Promise.all([
      cleanupExpiredPrefix('batches/', now),
      cleanupExpiredPrefix('staged/', now),
    ]);

    let removedTmpFiles = 0;
    try {
      const tmpEntries = await fsp.readdir(tmpDir, { withFileTypes: true });
      for (const entry of tmpEntries) {
        if (!entry.isFile()) continue;
        const filePath = path.join(tmpDir, entry.name);
        const stat = await fsp.stat(filePath).catch(() => null);
        if (stat && now - stat.mtimeMs > 60 * 60 * 1000) {
          await fsp.unlink(filePath).catch(() => {});
          removedTmpFiles += 1;
        }
      }
    } catch {
      // Ignore missing tmp dir.
    }

    return { removedBatches, removedStaged, removedTmpFiles };
  }

  return {
    driver: cfg.driver,
    rootDir,
    tmpDir,
    removeTempFiles,
    saveStagedFile,
    deleteStagedFile,
    deleteStagedFiles,
    getStagedFiles,
    saveBatch,
    deleteBatch,
    getBatch,
    getBatchFileStream,
    getBatchFileDownload,
    cleanupExpiredBatches,
    getStorageUsageBytes,
  };
}

module.exports = {
  createR2Storage,
  hasR2Config,
  resolveS3Config,
  encodeContentDisposition,
};
