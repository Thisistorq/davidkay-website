// Content reads/writes go through our own Netlify Function
// (netlify/functions/github-content.js), which holds the real GitHub
// token as a server-side environment variable — the browser never sees
// it. Earlier approaches (Netlify's Git Gateway, then embedding the token
// directly in this page) both failed: Git Gateway hit a platform-level
// restriction, and GitHub's own secret-scanning auto-revoked the embedded
// token within moments of it being committed.
const API_ROOT = "/.netlify/functions/github-content?path=";
// List every page this panel edits fields in.
const FILES = ["index.html", "about.html", "contact.html", "repertoire.html"];
let fileCache = {}; // filename -> { content, sha }

// ---- Direct Identity API auth (no widget) ----
// Requires Netlify Identity enabled on this site (Site configuration >
// Identity > Enable), with registration set to Invite only, and the site
// owner inviting each real user by email from that same panel.
const SESSION_KEY = 'admin_session';

function getSession() {
  const raw = localStorage.getItem(SESSION_KEY);
  return raw ? JSON.parse(raw) : null;
}
function saveTokenResponse(data) {
  const expires_at = Date.now() + (data.expires_in * 1000) - 60000; // refresh 1 min early
  localStorage.setItem(SESSION_KEY, JSON.stringify({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at
  }));
}
function clearSession() { localStorage.removeItem(SESSION_KEY); }

async function ensureValidToken() {
  const session = getSession();
  if (!session) return null;
  if (Date.now() < session.expires_at) return session.access_token;
  const res = await fetch('/.netlify/identity/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: session.refresh_token })
  });
  if (!res.ok) { clearSession(); return null; }
  const data = await res.json();
  saveTokenResponse(data);
  return data.access_token;
}

function showApp() {
  document.getElementById('login-gate').classList.add('hidden');
  document.getElementById('admin-app').classList.remove('hidden');
  init();
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('login-msg');
  msg.className = '';
  msg.textContent = 'Logging in…';
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  try {
    const res = await fetch('/.netlify/identity/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'password', username: email, password: password })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error_description || err.msg || ('Login failed (' + res.status + ')'));
    }
    const data = await res.json();
    saveTokenResponse(data);
    msg.textContent = '';
    showApp();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = 'error';
  }
});

// "Forgot password?" — asks Netlify Identity to email a recovery link. The
// link lands on the site root with #recovery_token=, script.js forwards it
// here, and the invite/recovery handler below lets the person set a new one.
document.getElementById('forgot-link').addEventListener('click', async (e) => {
  e.preventDefault();
  const out = document.getElementById('forgot-msg');
  const email = document.getElementById('login-email').value.trim();
  if (!email) { out.textContent = 'Type your email address above first, then click "Forgot password?" again.'; return; }
  out.textContent = 'Sending…';
  try {
    await fetch('/.netlify/identity/recover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
  } catch (err) { /* same message either way; don't reveal which emails exist */ }
  out.textContent = 'If that email has an account, a reset link is on its way. Check your spam folder too.';
});

document.getElementById('logout-btn').addEventListener('click', () => {
  clearSession();
  location.reload();
});

// ---- Invite / password-recovery links ----
// Netlify's invite and "forgot password" emails link here with
// #invite_token=... or #recovery_token=... in the URL — both mean "this
// person doesn't have a password yet, let them set one" rather than "log
// in with an existing one". Without this, clicking the invite link just
// lands on the ordinary login form with no way to set a first password.
(function () {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const inviteToken = params.get('invite_token');
  const recoveryToken = params.get('recovery_token');
  const token = inviteToken || recoveryToken;
  if (!token) return;
  const type = inviteToken ? 'signup' : 'recovery'; // GoTrue verifies an invite as a "signup" confirmation, not "invite"

  history.replaceState(null, '', location.pathname); // token is single-use; don't leave it sitting in the URL
  document.getElementById('login-gate').classList.add('hidden');
  document.getElementById('invite-gate').classList.remove('hidden');

  document.getElementById('invite-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = document.getElementById('invite-msg');
    const password = document.getElementById('invite-password').value;
    const confirm = document.getElementById('invite-password-confirm').value;
    if (password !== confirm) {
      msg.textContent = "Passwords don't match.";
      msg.className = 'error';
      return;
    }
    msg.className = '';
    msg.textContent = 'Setting password…';
    try {
      const res = await fetch('/.netlify/identity/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, token, password })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error_description || err.msg || ('Failed (' + res.status + ')'));
      }
      const data = await res.json();
      // GoTrue only applies `password` on /verify for invite (signup)
      // confirmations. For a "forgot password" recovery token it just logs
      // the user in and silently ignores the password, so the person gets in
      // once and then can't log back in. Always set the password explicitly
      // with the fresh access token so both flows really save it.
      const setRes = await fetch('/.netlify/identity/user', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + data.access_token },
        body: JSON.stringify({ password })
      });
      if (!setRes.ok) {
        const err = await setRes.json().catch(() => ({}));
        throw new Error(err.error_description || err.msg || ('Could not save password (' + setRes.status + ')'));
      }
      saveTokenResponse(data);
      msg.textContent = '';
      document.getElementById('invite-gate').classList.add('hidden');
      showApp();
    } catch (err) {
      msg.textContent = err.message + ' — if this keeps happening, use "Forgot password?" on the login page for a fresh link, or email hello@torqweb.nz.';
      msg.className = 'error';
    }
  });
})();

// If already logged in from a previous visit, skip straight to the app
if (getSession()) showApp();

// Every call to the GitHub proxy carries the Identity access token — the
// function rejects anything without a valid one, so the login is enforced
// server-side, not just by hiding this page.
async function apiFetch(path, opts = {}) {
  const token = await ensureValidToken();
  if (!token) { clearSession(); location.reload(); throw new Error("Session expired — please log in again"); }
  const headers = Object.assign({}, opts.headers, { Authorization: "Bearer " + token });
  return fetch(API_ROOT + path, Object.assign({}, opts, { headers }));
}

async function loadFile(name) {
  const res = await apiFetch(name);
  if (!res.ok) throw new Error("Failed to load " + name + " (" + res.status + ")");
  const data = await res.json();
  // atob() alone treats each decoded byte as its own character, which mangles
  // any multi-byte UTF-8 character (em dashes, curly quotes, names with
  // accents) — not just on save, but silently, in every field in the file,
  // even ones nobody touched. TextDecoder does the byte->text conversion
  // properly.
  const binary = atob(data.content.replace(/\n/g, ""));
  const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  const content = new TextDecoder("utf-8").decode(bytes);
  fileCache[name] = { content, sha: data.sha };
}

function getFieldValue(content, id) {
  // For simple <span id="...">TEXT</span> fields
  const simple = new RegExp('id="' + id + '">([\\s\\S]*?)</span>', 'i');
  const m = content.match(simple);
  return m ? m[1] : null;
}

function getDescValue(content, id) {
  // <div class="desc-edit" id="ID"> <p>...</p> <p>...</p> </div>
  const re = new RegExp('<div class="[^"]*desc-edit[^"]*" id="' + id + '">([\\s\\S]*?)</div>', 'i');
  const m = content.match(re);
  if (!m) return null;
  const paras = m[1].trim().split(/<\/p>\s*<p>/i).map(p =>
    p.replace(/^\s*<p>/i, '').replace(/<\/p>\s*$/i, '').trim()
  );
  return paras.join('\n\n');
}

function setDescValue(content, id, text) {
  const paras = text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const inner = '\n        ' + paras.map(p => '<p>' + p + '</p>').join('\n        ') + '\n      ';
  const re = new RegExp('(<div class="[^"]*desc-edit[^"]*" id="' + id + '">)([\\s\\S]*?)(</div>)', 'i');
  return content.replace(re, (m, a, b, c) => a + inner + c);
}

function getRepListValue(content, id) {
  // <!-- rep:ID:start --> ...repeated <div class="rep-year">...</div>... <!-- rep:ID:end -->
  // Converted to one "YEAR: item | item | item" line per year for the textarea.
  const re = new RegExp('<!-- rep:' + id + ':start -->([\\s\\S]*?)<!-- rep:' + id + ':end -->', 'i');
  const m = content.match(re);
  if (!m) return null;
  const yearRe = /<div class="rep-year"><span class="y">([^<]*)<\/span><div class="items">([\s\S]*?)<\/div><\/div>/gi;
  const lines = [];
  let ym;
  while ((ym = yearRe.exec(m[1])) !== null) {
    const year = ym[1].trim();
    const items = ym[2].split(/<br\s*\/?>/i).map(s => s.trim()).filter(Boolean);
    lines.push(year + ': ' + items.join(' | '));
  }
  return lines.join('\n');
}

function setRepListValue(content, id, text) {
  const parsed = text.split('\n').map(l => l.trim()).filter(Boolean).map(line => {
    const idx = line.indexOf(':');
    const year = (idx === -1 ? line : line.slice(0, idx)).trim();
    const items = (idx === -1 ? '' : line.slice(idx + 1)).split('|').map(s => s.trim()).filter(Boolean);
    return { year, items };
  }).filter(p => p.year && p.items.length);
  // Newest year first, regardless of the order typed/pasted in.
  parsed.sort((a, b) => parseInt(b.year, 10) - parseInt(a.year, 10));
  const inner = parsed.map(p =>
    '        <div class="rep-year"><span class="y">' + p.year + '</span><div class="items">' + p.items.join('<br>') + '</div></div>'
  ).join('\n');
  const re = new RegExp('(<!-- rep:' + id + ':start -->)([\\s\\S]*?)(<!-- rep:' + id + ':end -->)', 'i');
  return content.replace(re, (m, a, b, c) => a + '\n' + inner + '\n        ' + c);
}

function getLinkValue(content, id) {
  // <a href="HREF" id="ID">TEXT</a>
  const re = new RegExp('<a href="([^"]*)"[^>]*\\sid="' + id + '"[^>]*>([^<]*)</a>', 'i');
  const m = content.match(re);
  return m ? { href: m[1], text: m[2] } : null;
}

function setLinkValue(content, id, href, text) {
  const re = new RegExp('(<a href=")[^"]*("[^>]*\\sid="' + id + '"[^>]*>)[^<]*(</a>)', 'i');
  return content.replace(re, (m, a, b, c) => a + href + b + text + c);
}

function populateForm() {
  document.querySelectorAll('[data-id]').forEach(el => {
    const file = el.dataset.file;
    const id = el.dataset.id;
    const type = el.dataset.type;
    const content = fileCache[file].content;
    if (type === "desc") {
      const v = getDescValue(content, id);
      if (v !== null) el.value = v;
    } else if (type === "rep-list") {
      const v = getRepListValue(content, id);
      if (v !== null) el.value = v;
    } else if (type === "email" || type === "phone") {
      const v = getLinkValue(content, id);
      if (v) el.value = v.text;
    } else {
      const v = getFieldValue(content, id);
      if (v !== null) el.value = v;
    }
  });
}

function applyEdits() {
  const edited = {};
  FILES.forEach(f => edited[f] = fileCache[f].content);

  // simple text fields
  document.querySelectorAll('input[type=text]:not([data-type])').forEach(el => {
    const file = el.dataset.file, id = el.dataset.id;
    const re = new RegExp('(id="' + id + '">)([\\s\\S]*?)(</span>)', 'i');
    edited[file] = edited[file].replace(re, (m, a, b, c) => a + el.value + c);
  });

  // description textareas
  document.querySelectorAll('textarea[data-type="desc"]').forEach(el => {
    const file = el.dataset.file, id = el.dataset.id;
    edited[file] = setDescValue(edited[file], id, el.value);
  });

  // repertoire year lists
  document.querySelectorAll('textarea[data-type="rep-list"]').forEach(el => {
    const file = el.dataset.file, id = el.dataset.id;
    edited[file] = setRepListValue(edited[file], id, el.value);
  });

  // email field: one input controls both mailto: href and displayed text
  document.querySelectorAll('input[data-type="email"]').forEach(el => {
    const file = el.dataset.file, id = el.dataset.id;
    const value = el.value.trim();
    edited[file] = setLinkValue(edited[file], id, "mailto:" + value, value);
  });

  // phone field: one input controls both tel: href (digits only, keeping a leading +) and displayed text
  document.querySelectorAll('input[data-type="phone"]').forEach(el => {
    const file = el.dataset.file, id = el.dataset.id;
    const value = el.value.trim();
    edited[file] = setLinkValue(edited[file], id, "tel:" + value.replace(/[^\d+]/g, ''), value);
  });

  return edited;
}

async function saveFile(name, content, sha) {
  const res = await apiFetch(name, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "Update " + name + " via admin panel",
      content: btoa(unescape(encodeURIComponent(content))),
      sha: sha
    })
  });
  if (!res.ok) throw new Error("Failed to save " + name + " (" + res.status + ")");
}

document.getElementById('edit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = document.getElementById('save-msg');
  msg.textContent = "Saving…";
  try {
    const edited = applyEdits();
    for (const file of FILES) {
      if (edited[file] !== fileCache[file].content) {
        await saveFile(file, edited[file], fileCache[file].sha);
      }
    }
    const photoPaths = Object.keys(pendingPhotos);
    for (const path of photoPaths) {
      await savePhoto(path, pendingPhotos[path].dataUrl);
      delete pendingPhotos[path];
    }
    document.querySelectorAll('.photo-field.changed').forEach(f => f.classList.remove('changed'));
    msg.textContent = "Saved! Live in about 10–30 seconds.";
    await init(); // refresh cache/sha for further edits
  } catch (err) {
    msg.textContent = "Error: " + err.message;
  }
});

async function init() {
  const loadMsg = document.getElementById('load-msg');
  loadMsg.textContent = "Loading current content…";
  loadMsg.classList.remove('hidden');
  try {
    for (const f of FILES) await loadFile(f);
    populateForm();
    loadMsg.classList.add('hidden');
    document.getElementById('edit-form').classList.remove('hidden');
  } catch (err) {
    loadMsg.textContent = "Couldn't load content: " + err.message + " — try logging out and back in.";
  }
}

// ---- Photo uploads ----
const pendingPhotos = {}; // path -> { file, dataUrl }

document.querySelectorAll('.photo-grid-inputs input[type=file]').forEach(input => {
  input.addEventListener('change', () => {
    const file = input.files[0];
    if (!file) return;
    const paths = input.dataset.paths.split(',').map(p => p.trim());
    const reader = new FileReader();
    reader.onload = () => {
      paths.forEach(path => { pendingPhotos[path] = { file, dataUrl: reader.result }; });
      const field = input.closest('.photo-field');
      field.querySelector('.thumb').src = reader.result;
      field.classList.add('changed');
    };
    reader.readAsDataURL(file);
  });
});

async function savePhoto(path, dataUrl) {
  const base64 = dataUrl.split(',')[1];
  // Need the current sha to update an existing file
  const getRes = await apiFetch(path);
  const sha = getRes.ok ? (await getRes.json()).sha : undefined;
  const body = { message: "Update " + path + " via admin panel", content: base64 };
  if (sha) body.sha = sha;
  const res = await apiFetch(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error("Failed to save " + path + " (" + res.status + ")");
}
