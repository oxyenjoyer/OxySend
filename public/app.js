const form = document.getElementById('sendForm');
const recipientBox = document.getElementById('recipientBox');
const recipientChipsEl = document.getElementById('recipientChips');
const recipientCountEl = document.getElementById('recipientCount');
const toEmailInput = document.getElementById('toEmailInput');
const subjectInput = document.getElementById('mailSubject');
const messageInput = document.getElementById('mailMessage');
const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const fileListEl = document.getElementById('fileList');
const sizeSummaryEl = document.getElementById('sizeSummary');
const dropzoneHintEl = document.getElementById('dropzoneHint');
const deliveryModeNoteEl = document.getElementById('deliveryModeNote');
const errorBox = document.getElementById('errorBox');
const submitBtn = document.getElementById('submitBtn');
const successView = document.getElementById('successView');
const successDetail = document.getElementById('successDetail');
const downloadLinkBox = document.getElementById('downloadLinkBox');
const downloadLinkExpiry = document.getElementById('downloadLinkExpiry');
const downloadLinkAnchor = document.getElementById('downloadLinkAnchor');
const copyLinkBtn = document.getElementById('copyLinkBtn');
const previewBox = document.getElementById('previewBox');
const previewLink = document.getElementById('previewLink');
const sendAnotherBtn = document.getElementById('sendAnotherBtn');
const modeBadge = document.getElementById('modeBadge');

const BLOCKED_ATTACHMENT_EXTS = new Set([
  '.bat', '.cmd', '.com', '.cpl', '.dll', '.exe', '.hta', '.jar',
  '.js', '.jse', '.msi', '.msp', '.pif', '.ps1', '.reg', '.scr',
  '.sh', '.vb', '.vbe', '.vbs', '.wsf', '.wsh',
]);

const LOCAL_PART_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

let recipients = [];
let fileEntries = [];
let nextLocalId = 1;
let isSending = false;

let maxTotalMb = 500;
let directAttachMb = 15;
let linkTtlHours = 24;
let maxFiles = 20;
let maxRecipients = 10;

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > 254 || /[\r\n\s]/.test(trimmed)) return false;

  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) return false;

  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);

  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  if (!LOCAL_PART_RE.test(local)) return false;
  if (domain.length > 253) return false;

  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) return false;
  }

  const tld = labels[labels.length - 1];
  return tld.length >= 2 && !/^\d+$/.test(tld);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getTotalBytes() {
  return fileEntries.reduce((sum, entry) => sum + entry.size, 0);
}

function getExtension(filename) {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx).toLowerCase() : '';
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function clearError() {
  errorBox.textContent = '';
  errorBox.hidden = true;
}

function renderRecipients() {
  recipientChipsEl.innerHTML = '';

  recipients.forEach((email, index) => {
    const chip = document.createElement('span');
    chip.className = 'email-chip';

    const text = document.createElement('span');
    text.textContent = email;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'chip-remove';
    removeBtn.setAttribute('aria-label', `Remove ${email}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      recipients.splice(index, 1);
      clearError();
      renderRecipients();
    });

    chip.append(text, removeBtn);
    recipientChipsEl.appendChild(chip);
  });

  toEmailInput.placeholder =
    recipients.length === 0
      ? 'name@company.com, team@mail.uni.edu'
      : 'Add another email...';

  recipientCountEl.textContent =
    recipients.length > 0
      ? `${recipients.length} / ${maxRecipients} added`
      : 'Enter to add';
}

function addRecipientsFromText(rawText) {
  const tokens = String(rawText || '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);

  if (tokens.length === 0) return { added: 0, invalid: [], overLimit: false };

  const invalid = [];
  let added = 0;
  let overLimit = false;

  for (const token of tokens) {
    if (!isValidEmail(token)) {
      invalid.push(token);
      continue;
    }
    const exists = recipients.some((r) => r.toLowerCase() === token.toLowerCase());
    if (exists) continue;

    if (recipients.length >= maxRecipients) {
      overLimit = true;
      showError(`You can send to at most ${maxRecipients} recipients per email.`);
      break;
    }
    recipients.push(token);
    added += 1;
  }

  renderRecipients();
  return { added, invalid, overLimit };
}

function commitPendingRecipientInput() {
  const pending = toEmailInput.value.trim();
  if (!pending) return true;

  const { invalid, overLimit } = addRecipientsFromText(pending);
  if (invalid.length > 0) {
    showError(`Invalid email address: ${invalid.join(', ')}`);
    toEmailInput.value = invalid.join(', ');
    return false;
  }

  if (overLimit) {
    return false;
  }

  toEmailInput.value = '';
  return true;
}

function updateSummaryAndDeliveryNote() {
  const totalBytes = getTotalBytes();
  const maxBytes = maxTotalMb * 1024 * 1024;
  const directBytes = directAttachMb * 1024 * 1024;

  sizeSummaryEl.textContent = `${formatBytes(totalBytes)} / ${maxTotalMb} MB`;
  sizeSummaryEl.classList.toggle('over-limit', totalBytes > maxBytes);

  const hasBlockedExt = fileEntries.some((entry) =>
    BLOCKED_ATTACHMENT_EXTS.has(getExtension(entry.name))
  );

  if (fileEntries.length === 0) {
    deliveryModeNoteEl.hidden = true;
    return;
  }

  if (totalBytes > directBytes) {
    deliveryModeNoteEl.textContent = `Over ${directAttachMb} MB — will be sent as a ${linkTtlHours}-hour download link.`;
    deliveryModeNoteEl.hidden = false;
  } else if (hasBlockedExt) {
    deliveryModeNoteEl.textContent = `Executable or script file detected — will be sent as a ${linkTtlHours}-hour download link so mail providers don't block it.`;
    deliveryModeNoteEl.hidden = false;
  } else {
    deliveryModeNoteEl.hidden = true;
  }
}

function updateSubmitButtonState() {
  if (isSending) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Sending...';
    return;
  }
  const uploadingCount = fileEntries.filter((e) => e.status === 'uploading').length;
  submitBtn.disabled = false;
  if (uploadingCount > 0) {
    submitBtn.textContent = `Uploading (${uploadingCount})...`;
  } else {
    submitBtn.textContent = 'Send email';
  }
}

function updateFileRowUI(entry) {
  if (!entry.dom) return;
  const { bar, statusEl, retryBtn } = entry.dom;

  bar.style.width = `${entry.progress}%`;
  bar.classList.toggle('is-ready', entry.status === 'ready');
  bar.classList.toggle('is-error', entry.status === 'error');

  if (entry.status === 'uploading') {
    statusEl.textContent = `${entry.progress}%`;
    statusEl.className = 'file-status is-uploading';
    retryBtn.hidden = true;
  } else if (entry.status === 'ready') {
    statusEl.textContent = 'Ready';
    statusEl.className = 'file-status is-ready';
    retryBtn.hidden = true;
  } else {
    statusEl.textContent = entry.error || 'Upload failed';
    statusEl.className = 'file-status is-error';
    retryBtn.hidden = false;
  }
}

function createFileRowElement(entry) {
  const li = document.createElement('li');
  li.className = 'file-item file-item-upload';

  const topRow = document.createElement('div');
  topRow.className = 'file-row-top';

  const meta = document.createElement('div');
  meta.className = 'file-meta';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'file-name';
  nameSpan.textContent = entry.name;

  const sizeSpan = document.createElement('span');
  sizeSpan.className = 'file-size';
  sizeSpan.textContent = formatBytes(entry.size);

  meta.append(nameSpan, sizeSpan);

  const actions = document.createElement('div');
  actions.className = 'file-row-actions';

  const statusEl = document.createElement('span');
  statusEl.className = 'file-status';

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'retry-btn';
  retryBtn.textContent = 'Retry';
  retryBtn.hidden = true;
  retryBtn.addEventListener('click', () => {
    clearError();
    startFileUpload(entry);
  });

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'remove-btn';
  removeBtn.setAttribute('aria-label', `Remove ${entry.name}`);
  removeBtn.textContent = '×';
  removeBtn.addEventListener('click', () => removeFileEntry(entry.localId));

  actions.append(statusEl, retryBtn, removeBtn);
  topRow.append(meta, actions);

  const track = document.createElement('div');
  track.className = 'file-progress-track';
  const bar = document.createElement('div');
  bar.className = 'file-progress-bar';
  track.appendChild(bar);

  li.append(topRow, track);
  entry.dom = { li, bar, statusEl, retryBtn };
  updateFileRowUI(entry);
  return li;
}

function renderAllFileRows() {
  updateSummaryAndDeliveryNote();
  updateSubmitButtonState();

  if (fileEntries.length === 0) {
    fileListEl.hidden = true;
    fileListEl.innerHTML = '';
    return;
  }

  fileListEl.hidden = false;
  fileListEl.innerHTML = '';
  for (const entry of fileEntries) {
    fileListEl.appendChild(createFileRowElement(entry));
  }
}

function removeFileEntry(localId) {
  const index = fileEntries.findIndex((e) => e.localId === localId);
  if (index === -1) return;

  const [entry] = fileEntries.splice(index, 1);
  if (entry.xhr && entry.status === 'uploading') {
    entry.xhr.abort();
  }
  if (entry.uploadId) {
    fetch(`/api/uploads/${encodeURIComponent(entry.uploadId)}`, {
      method: 'DELETE',
    }).catch(() => {});
  }

  clearError();
  renderAllFileRows();
}

function startFileUpload(entry) {
  entry.status = 'uploading';
  entry.progress = 0;
  entry.error = null;
  entry.uploadId = null;

  const formData = new FormData();
  formData.append('file', entry.file, entry.name);

  const xhr = new XMLHttpRequest();
  entry.xhr = xhr;

  entry.promise = new Promise((resolve) => {
    xhr.open('POST', '/api/uploads');

    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      entry.progress = Math.min(99, Math.round((event.loaded / event.total) * 100));
      updateFileRowUI(entry);
    });

    xhr.addEventListener('load', () => {
      let body = {};
      try {
        body = JSON.parse(xhr.responseText || '{}');
      } catch {
        body = {};
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.ok && body.id) {
        entry.status = 'ready';
        entry.progress = 100;
        entry.uploadId = body.id;
      } else {
        entry.status = 'error';
        entry.error = body.error || 'Upload failed';
      }
      entry.xhr = null;
      updateFileRowUI(entry);
      updateSubmitButtonState();
      resolve();
    });

    xhr.addEventListener('error', () => {
      entry.status = 'error';
      entry.error = 'Network error';
      entry.xhr = null;
      updateFileRowUI(entry);
      updateSubmitButtonState();
      resolve();
    });

    xhr.addEventListener('abort', () => {
      entry.xhr = null;
      resolve();
    });

    xhr.send(formData);
  });

  updateFileRowUI(entry);
  updateSubmitButtonState();
}

function addFiles(incoming, hasDirectory = false) {
  clearError();
  if (hasDirectory) {
    showError('Folders cannot be dropped directly. Please select the files inside or zip the folder.');
  }

  const filesToAdd = Array.from(incoming || []);
  if (filesToAdd.length === 0) return;

  const maxBytes = maxTotalMb * 1024 * 1024;
  let runningTotal = getTotalBytes();
  const addedEntries = [];

  for (const file of filesToAdd) {
    if (fileEntries.length >= maxFiles) {
      showError(`You can attach up to ${maxFiles} files per email.`);
      break;
    }
    const alreadyAdded = fileEntries.some(
      (existing) =>
        existing.name === file.name &&
        existing.size === file.size &&
        existing.file.lastModified === file.lastModified
    );
    if (alreadyAdded) continue;

    if (runningTotal + file.size > maxBytes) {
      showError(`"${file.name}" would exceed the ${maxTotalMb} MB total limit.`);
      continue;
    }

    runningTotal += file.size;
    const entry = {
      localId: nextLocalId++,
      file,
      name: file.name,
      size: file.size,
      progress: 0,
      status: 'uploading',
      uploadId: null,
      error: null,
      xhr: null,
      promise: null,
      dom: null,
    };
    fileEntries.push(entry);
    addedEntries.push(entry);
  }

  renderAllFileRows();
  for (const entry of addedEntries) {
    startFileUpload(entry);
  }
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return;
    const data = await res.json();
    if (data.maxTotalMb) maxTotalMb = data.maxTotalMb;
    if (data.directAttachMb) directAttachMb = data.directAttachMb;
    if (data.linkTtlHours) linkTtlHours = data.linkTtlHours;
    if (data.maxFiles) maxFiles = data.maxFiles;
    if (data.maxRecipients) maxRecipients = data.maxRecipients;

    dropzoneHintEl.textContent = `Up to ${maxFiles} files, ${maxTotalMb} MB total (auto-links over ${directAttachMb} MB)`;
    if (data.mode === 'preview') {
      modeBadge.hidden = false;
    }
    renderRecipients();
    updateSummaryAndDeliveryNote();
  } catch {
    // Keep defaults if config fetch fails.
  }
}

recipientBox.addEventListener('click', () => toEmailInput.focus());

toEmailInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ',' || event.key === ';' || event.key === ' ') {
    if (toEmailInput.value.trim()) {
      event.preventDefault();
      clearError();
      commitPendingRecipientInput();
    } else if (event.key === 'Enter') {
      event.preventDefault();
    }
  } else if (event.key === 'Backspace' && toEmailInput.value === '' && recipients.length > 0) {
    recipients.pop();
    clearError();
    renderRecipients();
  }
});

toEmailInput.addEventListener('paste', (event) => {
  const pasted = event.clipboardData?.getData('text');
  if (!pasted) return;
  if (/[\s,;]/.test(pasted)) {
    event.preventDefault();
    clearError();
    const { invalid } = addRecipientsFromText(pasted);
    if (invalid.length > 0) {
      showError(`Invalid email address: ${invalid.join(', ')}`);
      toEmailInput.value = invalid.join(', ');
    }
  }
});

toEmailInput.addEventListener('blur', () => {
  if (toEmailInput.value.trim()) {
    clearError();
    commitPendingRecipientInput();
  }
});

dropzone.addEventListener('click', () => fileInput.click());

dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener('change', () => {
  addFiles(fileInput.files);
  fileInput.value = '';
});

// Prevent accidental browser navigation when dropping files slightly outside the dropzone.
window.addEventListener('dragover', (event) => {
  event.preventDefault();
});

window.addEventListener('drop', (event) => {
  if (!dropzone.contains(event.target)) {
    event.preventDefault();
  }
});

// Clean up any unsent staged files if the user closes or leaves the tab.
window.addEventListener('pagehide', () => {
  for (const entry of fileEntries) {
    if (entry.xhr && entry.status === 'uploading') {
      entry.xhr.abort();
    }
    if (entry.uploadId) {
      fetch(`/api/uploads/${encodeURIComponent(entry.uploadId)}`, {
        method: 'DELETE',
        keepalive: true,
      }).catch(() => {});
    }
  }
});

// Clear any values restored from browser back/forward cache.
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    form.reset();
    recipients = [];
    fileEntries = [];
    renderRecipients();
    renderAllFileRows();
  }
});

dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  dropzone.classList.add('dragging');
});

dropzone.addEventListener('dragleave', () => {
  dropzone.classList.remove('dragging');
});

dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropzone.classList.remove('dragging');

  const items = Array.from(event.dataTransfer?.items || []);
  let hasDirectory = false;
  const droppedFiles = [];

  if (items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry = item.webkitGetAsEntry();
      if (entry && entry.isDirectory) {
        hasDirectory = true;
        continue;
      }
      const file = item.getAsFile();
      if (file) droppedFiles.push(file);
    }
    addFiles(droppedFiles, hasDirectory);
  } else {
    addFiles(event.dataTransfer?.files, false);
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (isSending) return;
  clearError();

  if (!commitPendingRecipientInput()) {
    toEmailInput.focus();
    return;
  }

  if (recipients.length === 0) {
    showError('Please enter at least one recipient email address.');
    toEmailInput.focus();
    return;
  }

  if (fileEntries.length === 0) {
    showError('Please attach at least one file to send.');
    return;
  }

  if (getTotalBytes() > maxTotalMb * 1024 * 1024) {
    showError(`Total upload size exceeds ${maxTotalMb} MB.`);
    return;
  }

  isSending = true;
  updateSubmitButtonState();

  try {
    // If any files are still finishing upload, wait for them and send right away.
    const pendingUploads = fileEntries
      .filter((entry) => entry.status === 'uploading' && entry.promise)
      .map((entry) => entry.promise);
    if (pendingUploads.length > 0) {
      await Promise.all(pendingUploads);
    }

    const failed = fileEntries.filter((entry) => entry.status !== 'ready' || !entry.uploadId);
    if (failed.length > 0) {
      throw new Error('Some files failed to upload. Retry or remove them before sending.');
    }

    const res = await fetch('/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: recipients,
        subject: subjectInput.value.trim(),
        message: messageInput.value.trim(),
        uploadIds: fileEntries.map((entry) => entry.uploadId),
      }),
    });

    const result = await res.json().catch(() => ({}));
    if (!res.ok || !result.ok) {
      throw new Error(result.error || 'Could not send email.');
    }

    // Staged files were consumed by /api/send; clear them so pagehide doesn't delete them.
    fileEntries = [];
    renderAllFileRows();

    const countLabel = result.fileCount === 1 ? '1 file' : `${result.fileCount} files`;
    const targetList = Array.isArray(result.to) ? result.to.join(', ') : result.to;
    const deliveryModeLabel =
      result.deliveryType === 'link' ? 'via download link' : 'as email attachments';

    successDetail.textContent = `${countLabel} (${formatBytes(result.totalBytes)}) sent ${deliveryModeLabel} to ${targetList}.`;

    if (result.downloadUrl) {
      downloadLinkAnchor.href = result.downloadUrl;
      downloadLinkAnchor.textContent = result.downloadUrl;
      downloadLinkExpiry.textContent = `${linkTtlHours}-hour download link included in the email:`;
      downloadLinkBox.hidden = false;
    } else {
      downloadLinkBox.hidden = true;
    }

    if (result.previewUrl) {
      previewLink.href = result.previewUrl;
      previewBox.hidden = false;
    } else {
      previewBox.hidden = true;
    }

    form.hidden = true;
    successView.hidden = false;
  } catch (err) {
    showError(err.message || 'Could not send email.');
  } finally {
    isSending = false;
    updateSubmitButtonState();
  }
});

copyLinkBtn.addEventListener('click', async () => {
  const url = downloadLinkAnchor.href;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    copyLinkBtn.textContent = 'Copied';
    setTimeout(() => {
      copyLinkBtn.textContent = 'Copy';
    }, 1500);
  } catch {
    copyLinkBtn.textContent = 'Copy failed';
  }
});

sendAnotherBtn.addEventListener('click', () => {
  form.reset();
  recipients = [];
  fileEntries = [];
  clearError();
  renderRecipients();
  renderAllFileRows();
  successView.hidden = true;
  form.hidden = false;
  toEmailInput.focus();
});

loadConfig();
