const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createR2Storage, hasR2Config } = require('./r2Storage');

const TOKEN_RE = /^[a-f0-9]{32}$/;

function sanitizeFilename(name) {
  const leaf = String(name || 'file').split(/[/\\]/).pop() || 'file';
  const base = leaf.replace(/[\r\n\0]/g, '');
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'file';
}

function createLocalStorage(baseDir) {
  const rootDir = path.resolve(baseDir);
  const tmpDir = path.join(rootDir, 'tmp');
  const stagedDir = path.join(rootDir, 'staged');
  const batchesDir = path.join(rootDir, 'batches');

  function ensureDirsSync() {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.mkdirSync(batchesDir, { recursive: true });
  }

  ensureDirsSync();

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

  async function moveFile(src, dest) {
    try {
      await fsp.rename(src, dest);
    } catch (err) {
      if (err.code === 'EXDEV') {
        await fsp.copyFile(src, dest);
        await fsp.unlink(src);
      } else {
        throw err;
      }
    }
  }

  async function saveStagedFile(file, ttlHours = 2) {
    const id = crypto.randomBytes(16).toString('hex');
    const itemDir = path.join(stagedDir, id);
    await fsp.mkdir(itemDir, { recursive: true });

    const storedName = sanitizeFilename(file.originalname);
    const destPath = path.join(itemDir, storedName);
    const createdAt = Date.now();
    const expiresAt = createdAt + ttlHours * 60 * 60 * 1000;

    try {
      await moveFile(file.path, destPath);
      const meta = {
        id,
        originalname: file.originalname,
        storedName,
        size: file.size,
        mimetype: file.mimetype || 'application/octet-stream',
        createdAt,
        expiresAt,
      };
      await fsp.writeFile(path.join(itemDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
      return { ...meta, path: destPath };
    } catch (err) {
      await fsp.rm(itemDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async function deleteStagedFile(id) {
    if (!TOKEN_RE.test(String(id || ''))) return false;
    const itemDir = path.join(stagedDir, id);
    const existed = fs.existsSync(itemDir);
    await fsp.rm(itemDir, { recursive: true, force: true });
    return existed;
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

      const itemDir = path.join(stagedDir, id);
      const metaPath = path.join(itemDir, 'meta.json');
      let meta;
      try {
        const raw = await fsp.readFile(metaPath, 'utf8');
        meta = JSON.parse(raw);
      } catch {
        const err = new Error('One or more uploaded files are no longer available. Please re-upload.');
        err.code = 'STAGED_NOT_FOUND';
        throw err;
      }

      if (!meta || typeof meta.expiresAt !== 'number' || Date.now() > meta.expiresAt) {
        await deleteStagedFile(id);
        const err = new Error('One or more uploaded files expired. Please re-upload.');
        err.code = 'STAGED_NOT_FOUND';
        throw err;
      }

      const filePath = path.join(itemDir, path.basename(meta.storedName));
      if (!fs.existsSync(filePath)) {
        await deleteStagedFile(id);
        const err = new Error('One or more uploaded files are missing. Please re-upload.');
        err.code = 'STAGED_NOT_FOUND';
        throw err;
      }

      results.push({
        id: meta.id,
        originalname: meta.originalname,
        storedName: meta.storedName,
        size: meta.size,
        mimetype: meta.mimetype,
        path: filePath,
        getStream: async () => fs.createReadStream(filePath),
        getBuffer: () => fsp.readFile(filePath),
      });
    }

    return results;
  }

  async function linkOrCopyFile(src, dest) {
    try {
      await fsp.link(src, dest);
    } catch {
      await fsp.copyFile(src, dest);
    }
  }

  async function saveBatch({ files, subject, ttlHours = 24, preserveSource = false }) {
    const token = crypto.randomBytes(16).toString('hex');
    const batchDir = path.join(batchesDir, token);
    const filesDir = path.join(batchDir, 'files');
    await fsp.mkdir(filesDir, { recursive: true });

    const createdAt = Date.now();
    const expiresAt = createdAt + ttlHours * 60 * 60 * 1000;
    const savedFiles = [];

    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const fileId = `${i + 1}`;
        const storedName = `${fileId}-${sanitizeFilename(file.originalname)}`;
        const destPath = path.join(filesDir, storedName);
        if (preserveSource) {
          await linkOrCopyFile(file.path, destPath);
        } else {
          await moveFile(file.path, destPath);
        }
        savedFiles.push({
          id: fileId,
          originalname: file.originalname,
          storedName,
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

      await fsp.writeFile(
        path.join(batchDir, 'meta.json'),
        JSON.stringify(meta, null, 2),
        'utf8'
      );

      return meta;
    } catch (err) {
      await fsp.rm(batchDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async function deleteBatch(token) {
    if (!TOKEN_RE.test(String(token || ''))) return;
    const batchDir = path.join(batchesDir, token);
    await fsp.rm(batchDir, { recursive: true, force: true });
  }

  async function getBatch(token) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    const batchDir = path.join(batchesDir, token);
    const metaPath = path.join(batchDir, 'meta.json');

    try {
      const raw = await fsp.readFile(metaPath, 'utf8');
      const meta = JSON.parse(raw);
      if (!meta || typeof meta.expiresAt !== 'number' || Date.now() > meta.expiresAt) {
        await deleteBatch(token);
        return null;
      }
      return meta;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  function resolveBatchFilePath(token, storedName) {
    if (!TOKEN_RE.test(String(token || ''))) return null;
    const filesDir = path.resolve(batchesDir, token, 'files');
    const candidate = path.resolve(filesDir, path.basename(String(storedName || '')));
    if (!candidate.startsWith(filesDir + path.sep)) {
      return null;
    }
    return candidate;
  }

  async function cleanupExpiredDir(targetDir, now) {
    let removed = 0;
    try {
      const entries = await fsp.readdir(targetDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const entryDir = path.join(targetDir, entry.name);
        const metaPath = path.join(entryDir, 'meta.json');
        try {
          const raw = await fsp.readFile(metaPath, 'utf8');
          const meta = JSON.parse(raw);
          if (!meta || typeof meta.expiresAt !== 'number' || now > meta.expiresAt) {
            await fsp.rm(entryDir, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          const stat = await fsp.stat(entryDir).catch(() => null);
          if (stat && now - stat.mtimeMs > 60 * 60 * 1000) {
            await fsp.rm(entryDir, { recursive: true, force: true });
            removed += 1;
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`Error cleaning ${targetDir}:`, err.message);
      }
    }
    return removed;
  }

  async function cleanupExpiredBatches() {
    const now = Date.now();
    const removedBatches = await cleanupExpiredDir(batchesDir, now);
    const removedStaged = await cleanupExpiredDir(stagedDir, now);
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
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('Error during tmp cleanup:', err.message);
      }
    }

    return { removedBatches, removedStaged, removedTmpFiles };
  }

  async function getDirectoryBytes(dirPath) {
    let total = 0;
    try {
      const entries = await fsp.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          total += await getDirectoryBytes(fullPath);
        } else if (entry.isFile()) {
          const stat = await fsp.stat(fullPath).catch(() => null);
          if (stat) total += stat.size;
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`Error measuring ${dirPath}:`, err.message);
      }
    }
    return total;
  }

  async function getStorageUsageBytes() {
    const [tmpBytes, stagedBytes, batchesBytes] = await Promise.all([
      getDirectoryBytes(tmpDir),
      getDirectoryBytes(stagedDir),
      getDirectoryBytes(batchesDir),
    ]);
    return tmpBytes + stagedBytes + batchesBytes;
  }

  async function getBatchFileStream(batch, file) {
    const filePath = resolveBatchFilePath(batch.token, file.storedName);
    if (!filePath || !fs.existsSync(filePath)) {
      return null;
    }
    return fs.createReadStream(filePath);
  }

  async function getBatchFileDownload(batch, file) {
    const filePath = resolveBatchFilePath(batch.token, file.storedName);
    if (!filePath || !fs.existsSync(filePath)) {
      return null;
    }
    return { type: 'path', path: filePath, filename: file.originalname };
  }

  return {
    driver: 'local',
    rootDir,
    tmpDir,
    stagedDir,
    batchesDir,
    ensureDirsSync,
    removeTempFiles,
    saveStagedFile,
    deleteStagedFile,
    deleteStagedFiles,
    getStagedFiles,
    saveBatch,
    deleteBatch,
    getBatch,
    resolveBatchFilePath,
    getBatchFileStream,
    getBatchFileDownload,
    cleanupExpiredBatches,
    getStorageUsageBytes,
  };
}

function createStorage(baseDir, options = {}) {
  const configuredDriver = (options.driver || process.env.STORAGE_DRIVER || '').trim().toLowerCase();
  const useCloudS3 =
    configuredDriver === 'r2' ||
    configuredDriver === 'b2' ||
    configuredDriver === 's3' ||
    (configuredDriver !== 'local' && (Boolean(options.r2) || hasR2Config()));

  if (useCloudS3) {
    return createR2Storage(baseDir, options.r2);
  }
  return createLocalStorage(baseDir);
}

module.exports = {
  createStorage,
  createLocalStorage,
  createR2Storage,
  hasR2Config,
  sanitizeFilename,
  TOKEN_RE,
};
