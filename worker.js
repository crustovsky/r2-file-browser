// Safety cap for very large folders: listing stops after this many entries.
const MAX_LIST_ENTRIES = 10000;

export default {
  async fetch(request, env, ctx) {
    // Private by default: only serve requests that Cloudflare Access authenticated
    if (!ctx.access && String(env.ALLOW_PUBLIC) !== 'true') {
      return accessRequired(request);
    }

    const url = new URL(request.url);
    let path;
    try {
      path = decodeURIComponent(url.pathname.slice(1)); // strip leading /
    } catch {
      return new Response('Bad request', { status: 400 });
    }

    const isRead = request.method === 'GET' || request.method === 'HEAD';
    if (isRead && path && !path.endsWith('/')) {
      return serveFile(request, env, path);
    }

    // Only listings and writes need to know who is signed in
    const email = await signedInEmail(ctx);
    const canWrite = isUploader(email, env.UPLOADERS);

    if (isRead) {
      return listFolder(request, env, path, email, canWrite);
    }

    if (['PUT', 'POST', 'DELETE'].includes(request.method)) {
      // Uploaders only, from our own page: the custom header cannot be sent cross-site without CORS
      const origin = request.headers.get('origin');
      if (!canWrite || request.headers.get('x-file-browser') !== '1' || (origin && origin !== url.origin)) {
        return new Response('Forbidden', { status: 403 });
      }
      const uploadId = url.searchParams.get('uploadId');
      if (uploadId || request.method === 'POST') {
        return multipartUpload(request, env, path, uploadId, Number(url.searchParams.get('partNumber')));
      }
      if (request.method === 'PUT') {
        // A key ending in "/" with no body is a folder placeholder, as the R2 dashboard creates
        await env.BUCKET.put(path, request.body, {
          httpMetadata: { contentType: request.headers.get('content-type') || undefined },
        });
      } else if (path.endsWith('/')) {
        let listed;
        do {
          listed = await env.BUCKET.list({ prefix: path });
          if (listed.objects.length) await env.BUCKET.delete(listed.objects.map(o => o.key));
        } while (listed.truncated);
      } else {
        await env.BUCKET.delete(path);
      }
      return new Response(null, { status: 204 });
    }

    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, PUT, POST, DELETE' } });
  },
};

// Large files arrive in parts, each its own request, to stay under the request size limit:
//   POST /key                              start, returns { uploadId }
//   PUT /key?uploadId=...&partNumber=N     upload one part, returns { partNumber, etag }
//   POST /key?uploadId=...                 finish, body is the array of parts
//   DELETE /key?uploadId=...               abort
// R2 discards uploads that are never finished after 7 days.
async function multipartUpload(request, env, key, uploadId, partNumber) {
  if (!uploadId) {
    const created = await env.BUCKET.createMultipartUpload(key, {
      httpMetadata: { contentType: request.headers.get('content-type') || undefined },
    });
    return Response.json({ uploadId: created.uploadId });
  }
  const upload = env.BUCKET.resumeMultipartUpload(key, uploadId);
  if (request.method === 'PUT') {
    if (!(partNumber >= 1 && partNumber <= 10000)) return new Response('Bad part number', { status: 400 });
    return Response.json(await upload.uploadPart(partNumber, request.body));
  }
  if (request.method === 'POST') await upload.complete(await request.json());
  else await upload.abort();
  return new Response(null, { status: 204 });
}

async function signedInEmail(ctx) {
  try {
    return (await ctx.access?.getIdentity())?.email ?? null;
  } catch {
    return null;
  }
}

// UPLOADERS is a comma-separated list of emails and/or "@domain" entries.
function isUploader(email, uploaders = '') {
  const address = email?.toLowerCase();
  return !!address && String(uploaders).toLowerCase().split(',').map(e => e.trim())
    .some(e => e && (e.startsWith('@') ? address.endsWith(e) : address === e));
}

async function serveFile(request, env, key) {
  const object = await env.BUCKET.get(key, { range: request.headers });
  if (!object) return new Response('Not found', { status: 404 });

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
  headers.set('accept-ranges', 'bytes');
  headers.set('content-disposition', contentDisposition(key.split('/').pop()));
  headers.set('x-content-type-options', 'nosniff');

  let status = 200;
  let length = object.size;
  if (request.headers.has('range') && object.range) {
    const range = resolveRange(object.range, object.size);
    // R2 falls back to the whole object for ranges it cannot satisfy
    if (range.length < object.size) {
      headers.set('content-range', `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`);
      status = 206;
      length = range.length;
    }
  }
  headers.set('content-length', String(length));

  return new Response(request.method === 'HEAD' ? null : object.body, { status, headers });
}

async function listFolder(request, env, prefix, email, canWrite) {
  const folders = [];
  const files = [];
  let hasPlaceholder = false;
  let cursor;
  let capped = false;

  do {
    const listed = await env.BUCKET.list({ prefix, delimiter: '/', cursor });
    folders.push(...listed.delimitedPrefixes);
    for (const o of listed.objects) {
      if (o.key === prefix) hasPlaceholder = true;
      else files.push(o);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
    if (cursor && folders.length + files.length >= MAX_LIST_ENTRIES) {
      capped = true;
      cursor = undefined;
    }
  } while (cursor);

  if (prefix && !folders.length && !files.length && !hasPlaceholder) {
    return new Response('Not found', { status: 404 });
  }

  const parentPath = prefix ? prefix.split('/').slice(0, -2).map(s => `${s}/`).join('') : null;
  const deleteButton = key => (canWrite ? `<button class="delete" data-key="${escapeHtml(key)}">Delete</button>` : '');

  const rows = [
    parentPath !== null
      ? `<tr><td><a href="/${encodePath(parentPath)}">⬆ ..</a></td><td class="size"></td><td class="actions"></td></tr>`
      : '',
    ...folders.map(f => {
      const name = f.slice(prefix.length);
      return `<tr><td><a href="/${encodePath(f)}">📁 ${escapeHtml(name)}</a></td><td class="size"></td><td class="actions">${deleteButton(f)}</td></tr>`;
    }),
    ...files.map(f => {
      const name = f.key.slice(prefix.length);
      return `<tr><td><a href="/${encodePath(f.key)}">📄 ${escapeHtml(name)}</a></td><td class="size">${formatSize(f.size)}</td><td class="actions">${deleteButton(f.key)}</td></tr>`;
    }),
    !folders.length && !files.length
      ? '<tr><td class="muted">This folder is empty.</td><td class="size"></td><td class="actions"></td></tr>'
      : '',
    capped
      ? `<tr><td>Showing the first ${MAX_LIST_ENTRIES} entries only.</td><td class="size"></td><td class="actions"></td></tr>`
      : '',
  ].join('\n');

  const heading = `/${prefix.replace(/\/$/, '')}`;
  const nonce = canWrite ? crypto.randomUUID() : null;
  const toolbar = canWrite
    ? `
  <div class="toolbar">
    <button id="upload">Upload files</button>
    <button id="new-folder">New folder</button>
    <span id="status" class="muted">or drop files on this page</span>
    <input id="picker" type="file" multiple hidden>
  </div>`
    : '';
  const script = canWrite
    ? `<script nonce="${nonce}">const PREFIX = ${JSON.stringify(prefix).replaceAll('<', '\\u003c')};${UPLOADER_SCRIPT}</script>`
    : '';
  const body = `
  <header>
    <h1>${escapeHtml(heading)}</h1>
    ${email ? `<span>${escapeHtml(email)}</span>` : ''}
  </header>${toolbar}
  <table>${rows}</table>${String(env.SHOW_GITHUB_LINK) !== 'false' ? SOURCE_LINK : ''}
  ${script}`;
  return htmlResponse(request, page(escapeHtml(prefix ? heading : 'Files'), body), 200, nonce);
}

// rel="noreferrer" keeps this site's address from being sent to GitHub
const SOURCE_LINK = `
  <footer><a href="https://github.com/crustovsky/r2-file-browser" target="_blank" rel="noreferrer">r2-file-browser on GitHub</a></footer>`;

function accessRequired(request) {
  const body = `
  <main class="notice">
    <h1>🔒 This file browser is private</h1>
    <p>Cloudflare Access is not protecting this address yet, so no files are shown.</p>
    <h2>If you deployed this Worker, turn Access on</h2>
    <p>Workers &amp; Pages → <em>this Worker</em> → <strong>Access</strong> tab → <strong>Protect this Worker behind Access</strong> → <strong>All traffic</strong> (the default, Previews only, is not enough), choose who may sign in, then <strong>Apply Access</strong>.</p>
    <p class="muted">To make the listing public on purpose, set the <code>ALLOW_PUBLIC</code> variable to <code>true</code>.</p>
  </main>`;
  return htmlResponse(request, page('Private', body), 403);
}

function htmlResponse(request, html, status = 200, nonce = null) {
  const scriptPolicy = nonce ? `; script-src 'nonce-${nonce}'; connect-src 'self'` : '';
  return new Response(request.method === 'HEAD' ? null : html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-cache',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'${scriptPolicy}`,
      'x-content-type-options': 'nosniff',
    },
  });
}

// Browser-side code for uploaders. Kept as a string: wrangler's bundler rewrites
// function bodies, so Function.toString() would not run in the browser.
const UPLOADER_SCRIPT = String.raw`
const status = document.getElementById('status');
const picker = document.getElementById('picker');
const send = (method, key, body, { query = '', type, signal } = {}) =>
  fetch('/' + key.split('/').map(encodeURIComponent).join('/') + query, {
    method, body, signal, headers: { 'X-File-Browser': '1', ...(type && { 'Content-Type': type }) },
  }).then(r => {
    if (!r.ok) throw Object.assign(new Error((r.status + ' ' + r.statusText).trim()), { status: r.status });
    return r.status === 204 ? null : r.json();
  });
const done = () => location.reload();

// Workers accept request bodies up to 100 MB on the Free and Pro plans, so bigger files go in parts.
// R2 takes at most 10,000 parts, all the same size except the last.
const MB = 1024 * 1024;
const MAX_PART = 95 * MB;
const MAX_PARTS = 10000;
const PARALLEL_PARTS = 3;
const ATTEMPTS = 5;

async function uploadInParts(key, file, onProgress) {
  // Small parts keep the percentage moving: it only advances when a part finishes
  const partSize = Math.max(10 * MB, Math.ceil(file.size / MAX_PARTS / MB) * MB);
  if (partSize > MAX_PART) throw new Error(file.name + ' is too big to upload from the browser; use rclone');
  const count = Math.ceil(file.size / partSize);
  const { uploadId } = await send('POST', key, null, { type: file.type || 'application/octet-stream' });
  const query = '?uploadId=' + encodeURIComponent(uploadId);
  const stop = new AbortController();
  const parts = [];
  let next = 0;
  let sent = 0;

  const worker = async () => {
    while (next < count) {
      const i = next++;
      const chunk = file.slice(i * partSize, (i + 1) * partSize);
      for (let attempt = 1; ; attempt++) {
        try {
          parts[i] = await send('PUT', key, chunk, { query: query + '&partNumber=' + (i + 1), signal: stop.signal });
          break;
        } catch (err) {
          // Retry network errors and 5xx only: a 4xx will not get better
          if (stop.signal.aborted || attempt === ATTEMPTS || err.status < 500) throw err;
          await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
        }
      }
      sent += chunk.size;
      onProgress(sent / file.size);
    }
  };
  try {
    await Promise.all(Array.from({ length: PARALLEL_PARTS }, worker));
    await send('POST', key, JSON.stringify(parts), { query });
  } catch (err) {
    stop.abort();
    await send('DELETE', key, null, { query }).catch(() => {});
    throw err;
  }
}

async function upload(files) {
  try {
    for (const [i, file] of [...files].entries()) {
      const label = 'Uploading ' + (i + 1) + ' of ' + files.length + ': ' + file.name;
      status.textContent = label;
      if (file.size <= MAX_PART) await send('PUT', PREFIX + file.name, file);
      else await uploadInParts(PREFIX + file.name, file, p => { status.textContent = label + ' (' + Math.floor(p * 100) + '%)'; });
    }
    done();
  } catch (err) {
    status.textContent = 'Upload failed: ' + err.message;
  }
}

document.getElementById('upload').onclick = () => picker.click();
picker.onchange = () => upload(picker.files);
document.ondragover = e => e.preventDefault();
document.ondrop = e => { e.preventDefault(); upload(e.dataTransfer.files); };

document.getElementById('new-folder').onclick = () => {
  const name = prompt('New folder name')?.trim();
  if (name) send('PUT', PREFIX + name + '/').then(done, err => alert(err.message));
};
for (const button of document.querySelectorAll('button.delete')) {
  button.onclick = () => {
    const what = button.dataset.key.endsWith('/') ? 'this folder and everything in it' : 'this file';
    if (confirm('Delete ' + what + '?')) send('DELETE', button.dataset.key).then(done, err => alert(err.message));
  };
}`;

function resolveRange(range, size) {
  if (range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = range.offset ?? 0;
  return { offset, length: range.length ?? size - offset };
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

function formatSize(bytes) {
  const unit = Math.min(Math.floor(Math.log2(bytes || 1) / 10), 4);
  return unit ? `${(bytes / 1024 ** unit).toFixed(1)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}` : `${bytes} B`;
}

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${title}</title>
  <style>
    :root { --bg: #ffffff; --fg: #1a1a1a; --muted: #5c6370; --line: #e3e5e8; --link: #0b57d0; --panel: #f5f6f8; --danger: #b3261e; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #16181c; --fg: #e8eaed; --muted: #a3a9b2; --line: #2c3036; --link: #8ab4f8; --panel: #1f2227; --danger: #f2b8b5; }
    }
    body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; line-height: 1.5; background: var(--bg); color: var(--fg); max-width: 800px; margin: 40px auto; padding: 0 16px; }
    header { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; margin-bottom: 1.5rem; }
    header span { color: var(--muted); font-size: 0.85rem; }
    h1 { font-size: 1.25rem; margin: 0; word-break: break-all; }
    h2 { font-size: 1rem; margin: 1.5rem 0 0.5rem; }
    code { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; }
    button { font: inherit; font-size: 0.9rem; color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 4px 12px; cursor: pointer; }
    button:hover { border-color: var(--muted); }
    button.delete { color: var(--danger); font-size: 0.8rem; padding: 2px 8px; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 1rem; }
    .toolbar .muted { font-size: 0.85rem; }
    .notice { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 24px; }
    .notice h1 { margin-bottom: 0.75rem; }
    .muted { color: var(--muted); }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 8px 4px; border-bottom: 1px solid var(--line); word-break: break-all; }
    td.size { text-align: right; color: var(--muted); font-size: 0.85rem; width: 80px; white-space: nowrap; }
    td.actions { text-align: right; width: 1%; white-space: nowrap; }
    a { text-decoration: none; color: var(--link); }
    a:hover { text-decoration: underline; }
    footer { margin-top: 2rem; text-align: center; font-size: 0.8rem; }
    footer a { color: var(--muted); }
  </style>
</head>
<body>${body}
</body>
</html>`;
}
