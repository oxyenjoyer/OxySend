const form = document.getElementById('sendForm');
const toEmailInput = document.getElementById('toEmail');
const subjectInput = document.getElementById('mailSubject');
const messageInput = document.getElementById('mailMessage');
const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const fileListEl = document.getElementById('fileList');
const sizeSummaryEl = document.getElementById('sizeSummary');
const dropzoneHintEl = document.getElementById('dropzoneHint');
const errorBox = document.getElementById('errorBox');
const progressWrap = document.getElementById('progressWrap');
const progressBar = document.getElementById('progressBar');
const progressText = document.getElementById('progressText');
const submitBtn = document.getElementById('submitBtn');
const successView = document.getElementById('successView');
const successDetail = document.getElementById('successDetail');
const previewBox = document.getElementById('previewBox');
const previewLink = document.getElementById('previewLink');
const sendAnotherBtn = document.getElementById('sendAnotherBtn');
const modeBadge = document.getElementById('modeBadge');

let selectedFiles = [];
let maxTotalMb = 20;
let maxFiles = 10;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getTotalBytes() {
  return selectedFiles.reduce((sum, file) => sum + file.size, 0);
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function clearError() {
  errorBox.textContent = '';
  errorBox.hidden = true;
}

function renderFiles() {
  const totalBytes = getTotalBytes();
  const maxBytes = maxTotalMb * 1024 * 1024;

  sizeSummaryEl.textContent = `${formatBytes(totalBytes)} / ${maxTotalMb} MB`;
  sizeSummaryEl.classList.toggle('over-limit', totalBytes > maxBytes);

  if (selectedFiles.length === 0) {
    fileListEl.hidden = true;
    fileListEl.innerHTML = '';
    return;
  }

  fileListEl.hidden = false;
  fileListEl.innerHTML = '';

  selectedFiles.forEach((file, index) => {
    const li = document.createElement('li');
    li.className = 'file-item';

    const meta = document.createElement('div');
    meta.className = 'file-meta';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'file-name';
    nameSpan.textContent = file.name;

    const sizeSpan = document.createElement('span');
    sizeSpan.className = 'file-size';
    sizeSpan.textContent = formatBytes(file.size);

    meta.append(nameSpan, sizeSpan);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'remove-btn';
    removeBtn.setAttribute('aria-label', `Remove ${file.name}`);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => {
      selectedFiles.splice(index, 1);
      clearError();
      renderFiles();
    });

    li.append(meta, removeBtn);
    fileListEl.appendChild(li);
  });
}

function addFiles(incoming) {
  clearError();
  const filesToAdd = Array.from(incoming || []);
  if (filesToAdd.length === 0) return;

  for (const file of filesToAdd) {
    if (selectedFiles.length >= maxFiles) {
      showError(`You can attach up to ${maxFiles} files per email.`);
      break;
    }
    const alreadyAdded = selectedFiles.some(
      (existing) =>
        existing.name === file.name &&
        existing.size === file.size &&
        existing.lastModified === file.lastModified
    );
    if (!alreadyAdded) {
      selectedFiles.push(file);
    }
  }

  if (getTotalBytes() > maxTotalMb * 1024 * 1024) {
    showError(`Total file size exceeds ${maxTotalMb} MB. Remove a file to send.`);
  }

  renderFiles();
}

async function loadConfig() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return;
    const data = await res.json();
    if (data.maxTotalMb) maxTotalMb = data.maxTotalMb;
    if (data.maxFiles) maxFiles = data.maxFiles;
    dropzoneHintEl.textContent = `Up to ${maxFiles} files, ${maxTotalMb} MB total`;
    if (data.mode === 'preview') {
      modeBadge.hidden = false;
    }
    renderFiles();
  } catch {
    // Keep defaults if config fetch fails.
  }
}

function setSendingState(isSending) {
  submitBtn.disabled = isSending;
  submitBtn.textContent = isSending ? 'Sending...' : 'Send email';
  progressWrap.hidden = !isSending;
  if (!isSending) {
    progressBar.style.width = '0%';
    progressText.textContent = 'Uploading... 0%';
  }
}

function sendFormWithProgress(formData) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/send');

    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
      progressBar.style.width = `${pct}%`;
      progressText.textContent =
        pct < 100 ? `Uploading... ${pct}%` : 'Delivering email...';
    });

    xhr.addEventListener('load', () => {
      let body = {};
      try {
        body = JSON.parse(xhr.responseText || '{}');
      } catch {
        body = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body);
      } else {
        reject(new Error(body.error || 'Failed to send email.'));
      }
    });

    xhr.addEventListener('error', () => {
      reject(new Error('Network error while sending files.'));
    });

    xhr.send(formData);
  });
}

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
  addFiles(event.dataTransfer?.files);
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();

  const to = toEmailInput.value.trim();
  if (!to || !toEmailInput.checkValidity()) {
    showError('Please enter a valid recipient email address.');
    toEmailInput.focus();
    return;
  }

  if (selectedFiles.length === 0) {
    showError('Please attach at least one file to send.');
    return;
  }

  if (getTotalBytes() > maxTotalMb * 1024 * 1024) {
    showError(`Total attachment size exceeds ${maxTotalMb} MB.`);
    return;
  }

  const formData = new FormData();
  formData.append('to', to);
  formData.append('subject', subjectInput.value.trim());
  formData.append('message', messageInput.value.trim());
  selectedFiles.forEach((file) => {
    formData.append('files', file, file.name);
  });

  setSendingState(true);
  try {
    const result = await sendFormWithProgress(formData);
    const label = result.fileCount === 1 ? '1 file' : `${result.fileCount} files`;
    successDetail.textContent = `${label} (${formatBytes(result.totalBytes)}) sent to ${result.to}.`;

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
    setSendingState(false);
  }
});

sendAnotherBtn.addEventListener('click', () => {
  form.reset();
  selectedFiles = [];
  clearError();
  renderFiles();
  successView.hidden = true;
  form.hidden = false;
  toEmailInput.focus();
});

loadConfig();
