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

    if (request.method === 'PUT' || request.method === 'DELETE') {
      // Uploaders only, from our own page: the custom header cannot be sent cross-site without CORS
      const origin = request.headers.get('origin');
      if (!canWrite || request.headers.get('x-file-browser') !== '1' || (origin && origin !== url.origin)) {
        return new Response('Forbidden', { status: 403 });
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

    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD, PUT, DELETE' } });
  },
};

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
  const object = await env.BUCKET.get(key, { onlyIf: request.headers, range: request.headers });

  if (!object) {
    // "/photos" should behave like "/photos/" when it is a folder
    const probe = await env.BUCKET.list({ prefix: `${key}/`, limit: 1 });
    if (probe.objects.length || probe.delimitedPrefixes.length) {
      return Response.redirect(new URL(`/${encodePath(key)}/`, request.url), 301);
    }
    return new Response('Not found', { status: 404 });
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
  headers.set('etag', object.httpEtag);
  headers.set('accept-ranges', 'bytes');
  headers.set('content-disposition', contentDisposition(key.split('/').pop()));
  headers.set('x-content-type-options', 'nosniff');

  // A failed precondition returns metadata without a body
  if (!('body' in object)) {
    const conditionalGet = request.headers.has('if-none-match') || request.headers.has('if-modified-since');
    return new Response(null, { status: conditionalGet ? 304 : 412, headers });
  }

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

  const siteTitle = env.SITE_TITLE || 'Files';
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
  <table>${rows}</table>
  ${script}`;
  const title = prefix ? `${heading} · ${siteTitle}` : siteTitle;

  return htmlResponse(request, page(escapeHtml(title), body), 200, nonce);
}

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
const send = (method, key, body) =>
  fetch('/' + key.split('/').map(encodeURIComponent).join('/'), { method, body, headers: { 'X-File-Browser': '1' } })
    .then(r => { if (!r.ok) throw new Error(r.status + ' ' + r.statusText); });
const done = () => location.reload();

async function upload(files) {
  try {
    for (const [i, file] of [...files].entries()) {
      // Workers accept request bodies up to 100 MB on the Free and Pro plans
      if (file.size > 100 * 1024 * 1024) throw new Error(file.name + ' is over 100 MB; upload it via the R2 dashboard or rclone');
      status.textContent = 'Uploading ' + (i + 1) + ' of ' + files.length + ': ' + file.name;
      await send('PUT', PREFIX + file.name, file);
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
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatSize(bytes) {
  const units = ['KB', 'MB', 'GB', 'TB'];
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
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
    li { margin-bottom: 0.5rem; }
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
  </style>
</head>
<body>${body}
</body>
</html>`;
}
