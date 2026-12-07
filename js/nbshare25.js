// ============================================================
// SHARE — PocketBase snapshots, share links and version history
// ============================================================
// Loaded after nbrunner25.js. All entry points are exposed on
// window.nbshare* so a saved/exported notebook keeps working.
//
// URL formats (everything needed comes from the URL — no localStorage):
//   #<short_id>
//   #<short_id>-<title_slug>
//   #<short_id>:<edit_token>
//   #<short_id>-<title_slug>:<edit_token>
// ============================================================

(function () {
    'use strict';

    // ---- configuration (persisted by saveHtml / exported settings) ----
    if (typeof window.SHARE_DB_URL === 'undefined') window.SHARE_DB_URL = '';
    if (typeof window.SHARE_COLLECTION === 'undefined' || !window.SHARE_COLLECTION) {
        window.SHARE_COLLECTION = 'notebooks';
    }
    if (typeof window.SHARE_TEMPLATE_URL === 'undefined') window.SHARE_TEMPLATE_URL = '';
    if (typeof window.SHARE_LOAD_ALERT === 'undefined') window.SHARE_LOAD_ALERT = true;
    if (typeof window.SHARE_UPLOAD_ALERT === 'undefined') window.SHARE_UPLOAD_ALERT = true;

    const SHARE_MAX_VERSIONS = 3;

    // Factory defaults captured from the notebook's SHARE_* values.
    // The inline <script> of the page assigns window.SHARE_* AFTER this file
    // is parsed, so the snapshot is taken on DOMContentLoaded (see boot()).
    const SHARE_DEFAULTS = { dbUrl: '', collection: 'notebooks', templateUrl: '' };
    let shareDefaultsCaptured = false;

    function captureShareDefaults() {
        if (shareDefaultsCaptured) return;
        shareDefaultsCaptured = true;
        SHARE_DEFAULTS.dbUrl = String(window.SHARE_DB_URL || '').trim();
        SHARE_DEFAULTS.collection = String(window.SHARE_COLLECTION || 'notebooks').trim() || 'notebooks';
        SHARE_DEFAULTS.templateUrl = String(window.SHARE_TEMPLATE_URL || '').trim();
    }
    const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_';
    const SHORT_ID_RE = /^[a-z0-9]{6}$/;
    const EDIT_TOKEN_RE = /^[A-Za-z0-9_]{6,32}$/;

    // Runtime state (never persisted; rebuilt from the URL on every load)
    const state = {
        shortId: '',
        titleSlug: '',
        editToken: '',
        persistedToken: '',
        notes: '',
        origin: '',
        record: null,          // internal PocketBase record (kept in memory)
        loadedSavedAt: '',     // notebooks[0].saved_at of the version we loaded
        busy: false,
        autoLoaded: false
    };
    window.nbshareState = state;

    // ============================================================
    // small helpers
    // ============================================================
    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function q(id) {
        return document.getElementById(id);
    }

    function formatTime(value) {
        if (!value) return 'unknown time';
        const d = new Date(value);
        if (isNaN(d.getTime())) return String(value);
        return d.toLocaleString();
    }

    function randomString(length, alphabet) {
        const chars = alphabet || ID_ALPHABET;
        const out = [];
        if (window.crypto && window.crypto.getRandomValues) {
            const buf = new Uint32Array(length);
            window.crypto.getRandomValues(buf);
            for (let i = 0; i < length; i++) out.push(chars[buf[i] % chars.length]);
        } else {
            for (let i = 0; i < length; i++) {
                out.push(chars[Math.floor(Math.random() * chars.length)]);
            }
        }
        return out.join('');
    }

    function generateShortId() {
        return randomString(6, ID_ALPHABET);
    }

    function generateEditToken() {
        return randomString(8, TOKEN_ALPHABET);
    }


    // ============================================================
    // sanitisation (title_slug / edit_token)
    // ============================================================
    function sanitizeTitleSlug(value, maxLength) {
        const max = maxLength || 50;
        let s = String(value == null ? '' : value).toLowerCase();

        // common letters that NFD does not decompose
        s = s.replace(/ß/g, 'ss')
             .replace(/æ/g, 'ae')
             .replace(/œ/g, 'oe')
             .replace(/ø/g, 'o')
             .replace(/đ/g, 'd')
             .replace(/ð/g, 'd')
             .replace(/ł/g, 'l')
             .replace(/þ/g, 'th');

        // strip diacritics
        if (s.normalize) {
            s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        }

        // anything that is not a-z or 0-9 becomes a hyphen
        s = s.replace(/[^a-z0-9]+/g, '-');
        s = s.replace(/-+/g, '-').replace(/^-+|-+$/g, '');

        if (s.length > max) s = s.slice(0, max).replace(/-+$/g, '');
        return s;
    }

    function sanitizeEditToken(value) {
        // hyphens, colons, whitespace and URL-unsafe characters -> "_"
        let s = String(value == null ? '' : value).trim();
        s = s.replace(/[^A-Za-z0-9_]+/g, '_');
        return s.slice(0, 32);
    }

    // ============================================================
    // URL parsing / building
    // ============================================================
    function parseHash(hash) {
        const raw = String(hash || '').replace(/^#/, '');
        if (!raw) return null;

        let main = raw;
        let token = '';
        const colon = raw.indexOf(':');
        if (colon >= 0) {
            token = raw.slice(colon + 1);
            main = raw.slice(0, colon);
        }

        const hyphen = main.indexOf('-');
        const shortId = (hyphen >= 0 ? main.slice(0, hyphen) : main).toLowerCase();
        if (!SHORT_ID_RE.test(shortId)) return null;

        const titleSlug = hyphen >= 0 ? sanitizeTitleSlug(main.slice(hyphen + 1)) : '';
        const editToken = sanitizeEditToken(token);

        return {
            shortId: shortId,
            titleSlug: titleSlug,
            editToken: EDIT_TOKEN_RE.test(editToken) ? editToken : ''
        };
    }

    function getTemplateUrl() {
        let t = String(window.SHARE_TEMPLATE_URL || '').trim();
        if (!t) t = String(window.location.href || '');
        return t.split('#')[0];
    }

    function buildShareLink(shortId, titleSlug, editToken) {
        let frag = String(shortId || '');
        const slug = sanitizeTitleSlug(titleSlug);
        if (slug) frag += '-' + slug;
        if (editToken) frag += ':' + sanitizeEditToken(editToken);
        return getTemplateUrl() + '#' + frag;
    }

    // Keep the address bar in sync after publish/fork so a reload works.
    function updateAddressHash() {
        const token = state.persistedToken || state.editToken;
        const frag = '#' + state.shortId +
            (state.titleSlug ? '-' + state.titleSlug : '') +
            (token ? ':' + token : '');
        try {
            history.replaceState(null, '', window.location.pathname + window.location.search + frag);
        } catch (e) { /* ignore */ }
    }

    // ============================================================
    // PocketBase REST client
    // ============================================================
    function apiRoot() {
        const url = String(window.SHARE_DB_URL || '').trim().replace(/\/+$/, '');
        const collection = String(window.SHARE_COLLECTION || 'notebooks').trim() || 'notebooks';
        if (!url) {
            throw new Error(
                'Share database URL is not configured. Open Share → Advanced settings and enter the PocketBase URL.'
            );
        }
        return url + '/api/collections/' + encodeURIComponent(collection) + '/records';
    }

    async function fetchJson(url, options) {
        let response;
        try {
            response = await fetch(url, options || {});
        } catch (networkError) {
            throw new Error('Network error — check the database URL and CORS settings (' +
                networkError.message + ').');
        }

        let data = null;
        try { data = await response.json(); } catch (e) { /* no body */ }

        if (!response.ok) {
            let message = 'HTTP ' + response.status;
            if (data && data.message) message = data.message;
            if (data && data.data) {
                try {
                    const detail = Object.keys(data.data)
                        .map(k => k + ': ' + (data.data[k].message || data.data[k].code || 'invalid'))
                        .join('; ');
                    if (detail) message += ' (' + detail + ')';
                } catch (e) { /* ignore */ }
            }
            const err = new Error(message);
            err.status = response.status;
            err.data = data;
            throw err;
        }
        return data;
    }

    async function getRecordByShortId(shortId) {
        const filter = encodeURIComponent("short_id='" + shortId + "'");
        const data = await fetchJson(
            apiRoot() + '?perPage=1&skipTotal=1&filter=' + filter,
            { method: 'GET' }
        );
        const items = (data && data.items) || [];
        return items.length ? items[0] : null;
    }

    async function createRecord(payload) {
        return fetchJson(apiRoot(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
    }

    async function patchRecord(recordId, token, payload) {
        const url = apiRoot() + '/' + encodeURIComponent(recordId) +
            '?token=' + encodeURIComponent(token);
        return fetchJson(url, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
    }

    function isDuplicateShortIdError(err) {
        const data = err && err.data && err.data.data;
        if (!data || !data.short_id) return false;
        return data.short_id.code === 'validation_not_unique' ||
            /unique/i.test(data.short_id.message || '');
    }

    async function createRecordWithUniqueId(payload) {
        let lastError = null;
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                return await createRecord(payload);
            } catch (err) {
                lastError = err;
                if (!isDuplicateShortIdError(err) || attempt === 4) throw err;
                payload.short_id = generateShortId();
                state.shortId = payload.short_id;
                const field = q('nbshareShortId');
                if (field) field.value = payload.short_id;
            }
        }
        throw lastError;
    }

    function latestSavedAt(record) {
        const list = record && Array.isArray(record.notebooks) ? record.notebooks : [];
        if (list.length && list[0] && list[0].saved_at) return String(list[0].saved_at);
        return record && record.updated ? String(record.updated) : '';
    }

    // ============================================================
    // notebook snapshot helpers
    // ============================================================
    function cleanNotebook(ipynb) {
        const copy = JSON.parse(JSON.stringify(ipynb || {}));
        (copy.cells || []).forEach(cell => {
            delete cell.outputs;
            delete cell.execution_count;
        });
        return copy;
    }

    async function createSnapshot() {
        if (typeof collectNotebookAsIPYNB !== 'function') {
            throw new Error('Notebook export function is not available.');
        }
        const notebook = await collectNotebookAsIPYNB(false); // no outputs
        return {
            // ISO-8601 UTC, e.g. 2026-12-03T09:45:00.123Z. Milliseconds are
            // kept so two rapid saves cannot share the same timestamp (the
            // concurrency check compares these strings).
            saved_at: new Date().toISOString(),
            notebook: cleanNotebook(notebook)
        };
    }

    function loadNotebookObject(ipynb) {
        const container = document.querySelector('.nb-worksheet');
        if (!container) {
            console.warn('[nbshare] notebook container not found');
            return;
        }
        if (typeof createMarkdownCell !== 'function' || typeof createCodeCell !== 'function') {
            console.warn('[nbshare] notebook cell factories are not available');
            return;
        }

        container.innerHTML = '';

        const cells = Array.isArray(ipynb && ipynb.cells) ? ipynb.cells : [];
        cells.forEach(cellData => {
            let source = Array.isArray(cellData.source)
                ? cellData.source.join('')
                : String(cellData.source || '');
            source = source.replace(/[\u200B\u200C\u200D\uFEFF]/g, '');

            if (cellData.cell_type === 'markdown') {
                container.appendChild(createMarkdownCell(source));
            } else if (cellData.cell_type === 'code') {
                const codeCell = createCodeCell(source);
                container.appendChild(codeCell);
                if (typeof addControlBar === 'function') addControlBar(codeCell);
            }
        });

        if (typeof removeSageCellNumbering === 'function') removeSageCellNumbering();
        if (typeof reprocessNotebook === 'function') {
            setTimeout(reprocessNotebook, 300);
            setTimeout(reprocessNotebook, 1200);
        }
        if (typeof addSageCellNumbering === 'function') {
            setTimeout(addSageCellNumbering, 400);
        }
    }

    // ============================================================
    // clipboard + status helpers
    // ============================================================
    function fallbackCopy(text) {
        if (typeof copyToClipboard === 'function') {
            copyToClipboard(text);
            return;
        }
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
    }

    function copyText(text) {
        return new Promise((resolve, reject) => {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text)
                    .then(resolve)
                    .catch(() => {
                        try { fallbackCopy(text); resolve(); }
                        catch (e) { reject(e); }
                    });
            } else {
                try { fallbackCopy(text); resolve(); }
                catch (e) { reject(e); }
            }
        });
    }

    function setStatus(message, kind) {
        const box = q('nbshareStatus');
        if (!box) return;
        box.className = 'nbshare-status' + (kind ? ' nbshare-status-' + kind : '');
        box.textContent = message || '';
    }

    // ============================================================
    // toast (top-left, shown after loading a shared notebook)
    // ============================================================
    function showToast(title, lines) {
        let toast = q('nbshareToast');
        if (toast) toast.remove();

        toast = el('div', 'nbshare-toast');
        toast.id = 'nbshareToast';

        const close = el('button', 'nbshare-toast-close', '\u00d7');
        close.type = 'button';
        close.title = 'Close';
        close.onclick = () => toast.remove();

        toast.appendChild(close);
        toast.appendChild(el('div', 'nbshare-toast-title', title));

        (lines || []).forEach(line => {
            if (!line) return;
            if (line.nodeType) toast.appendChild(line);
            else toast.appendChild(el('div', 'nbshare-toast-line', line));
        });

        document.body.appendChild(toast);

        setTimeout(() => toast.classList.add('nbshare-toast-hide'), 14000);
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 14600);
    }

    // ============================================================
    // modal UI helpers
    // ============================================================
    function modeName() {
        if (!state.record) return 'new';
        return state.persistedToken ? 'owner' : 'viewer';
    }

    function updateSlugPreview() {
        const slugField = q('nbshareTitleSlug');
        const preview = q('nbshareSlugPreview');
        if (!slugField || !preview) return;
        const slug = sanitizeTitleSlug(slugField.value);
        preview.textContent = slug
            ? 'Link title: ' + slug
            : 'No title — the link will contain only the document ID.';
    }

    // ---- Load / Upload confirmation flags (persisted as SHARE_*_ALERT) ----
    function alertsEnabled(kind) {
        if (kind === 'load') return window.SHARE_LOAD_ALERT !== false;
        return window.SHARE_UPLOAD_ALERT !== false;
    }

    function hideConfirm() {
        const box = q('nbshareConfirm');
        if (!box) return;
        box.style.display = 'none';
        box.innerHTML = '';
    }

    // Generic in-dialog confirmation panel. Unlike window.confirm it can show
    // the stored notes and, for uploads, let the user edit them directly.
    function showConfirm(options) {
        const box = q('nbshareConfirm');
        if (!box) return;

        box.innerHTML = '';
        box.style.display = '';

        box.appendChild(el('div', 'nbshare-confirm-title', options.title || 'Confirm'));

        const text = el('p', 'nbshare-confirm-text');
        (options.lines || []).forEach(function (line, index) {
            if (index) text.appendChild(document.createElement('br'));
            text.appendChild(document.createTextNode(line));
        });
        box.appendChild(text);

        let notesArea = null;
        if (options.notesEditable) {
            const label = el('label', 'nbshare-label', options.notesLabel || 'Notes saved with this upload');
            label.setAttribute('for', 'nbshareConfirmNotes');
            box.appendChild(label);

            notesArea = document.createElement('textarea');
            notesArea.id = 'nbshareConfirmNotes';
            notesArea.rows = 3;
            notesArea.value = options.notes || '';
            box.appendChild(notesArea);
        } else if (options.notes) {
            box.appendChild(el('div', 'nbshare-confirm-notes', options.notes));
        }

        const buttons = el('div', 'nbshare-confirm-actions');

        const confirmBtn = el('button', 'nbshare-btn nbshare-primary', options.confirmLabel || 'Continue');
        confirmBtn.type = 'button';
        confirmBtn.onclick = function () {
            const value = notesArea ? notesArea.value : options.notes;
            hideConfirm();
            options.onConfirm(value);
        };

        const cancelBtn = el('button', 'nbshare-secondary', 'Cancel');
        cancelBtn.type = 'button';
        cancelBtn.onclick = hideConfirm;

        buttons.appendChild(confirmBtn);
        buttons.appendChild(cancelBtn);
        box.appendChild(buttons);

        box.scrollIntoView({ block: 'nearest' });
    }

    function refreshUi() {
        const mode = modeName();
        const tokenValid = EDIT_TOKEN_RE.test(state.editToken);

        const newIdBtn = q('nbshareNewId');
        if (newIdBtn) newIdBtn.style.display = state.record ? 'none' : '';

        const tokenField = q('nbshareEditToken');
        if (tokenField) tokenField.disabled = (mode === 'viewer');

        const notesField = q('nbshareNotes');
        if (notesField) notesField.readOnly = (mode === 'viewer');

        const updateBtn = q('nbshareUpdate');
        if (updateBtn) {
            updateBtn.style.display = mode === 'viewer' ? 'none' : '';
            updateBtn.disabled = state.busy || !tokenValid;
            updateBtn.textContent = state.record ? 'Upload' : 'Upload (publish)';
            updateBtn.title = tokenValid
                ? 'Store a new clean snapshot in the database (Alt+U)'
                : 'Enter a valid edit token first.';
        }

        const loadBtn = q('nbshareLoad');
        if (loadBtn) {
            loadBtn.disabled = state.busy || !window.SHARE_DB_URL;
            loadBtn.title = window.SHARE_DB_URL
                ? 'Fetch the latest version from the database (Alt+L)'
                : 'Configure the database URL in Advanced settings first.';
        }

        const loadAlertBox = q('nbshareLoadAlert');
        if (loadAlertBox) {
            loadAlertBox.checked = window.SHARE_LOAD_ALERT !== false;
            loadAlertBox.disabled = state.busy;
        }

        const uploadAlertBox = q('nbshareUploadAlert');
        if (uploadAlertBox) {
            uploadAlertBox.checked = window.SHARE_UPLOAD_ALERT !== false;
            uploadAlertBox.disabled = state.busy;
        }

        const forkBtn = q('nbshareFork');
        if (forkBtn) forkBtn.disabled = state.busy;

        const randomBtn = q('nbshareNewToken');
        if (randomBtn) randomBtn.disabled = state.busy || mode === 'viewer';

        const copyEditor = q('nbshareCopyEditor');
        if (copyEditor) copyEditor.disabled = !tokenValid;

        const hint = q('nbshareModeHint');
        if (hint) {
            if (mode === 'new') {
                hint.textContent = 'This notebook is not published yet. Press Upload to create the record, ' +
                    'then copy a link.';
            } else if (mode === 'owner') {
                hint.textContent = 'Editor link loaded. Upload stores a new clean snapshot ' +
                    '(outputs removed, ' + SHARE_MAX_VERSIONS + ' versions kept). Load fetches the latest version.';
            } else {
                hint.textContent = 'Public link loaded (no edit token). You can load a stored version or ' +
                    'create a fork. Uploading requires the editor link.';
            }
        }

        const tokenHint = q('nbshareTokenHint');
        if (tokenHint) {
            tokenHint.textContent = tokenValid
                ? 'Token OK (' + state.editToken.length + ' characters).'
                : 'Allowed: A–Z, a–z, 0–9 and _ (6–32 characters).';
            tokenHint.className = 'nbshare-hint' + (tokenValid ? ' nbshare-hint-ok' : ' nbshare-hint-warn');
        }
    }

    function syncFields() {
        const shortField = q('nbshareShortId');
        const slugField = q('nbshareTitleSlug');
        const tokenField = q('nbshareEditToken');
        const notesField = q('nbshareNotes');

        if (shortField) shortField.value = state.shortId;
        if (slugField) slugField.value = state.titleSlug;
        if (tokenField) tokenField.value = state.editToken;
        if (notesField) notesField.value = state.notes;

        const dbField = q('nbshareDbUrl');
        const collField = q('nbshareCollection');
        const tplField = q('nbshareTemplateUrl');
        if (dbField) dbField.value = window.SHARE_DB_URL || '';
        if (collField) collField.value = window.SHARE_COLLECTION || 'notebooks';
        if (tplField) tplField.value = window.SHARE_TEMPLATE_URL || '';

        updateSlugPreview();
        renderVersions();
        refreshUi();
    }

    function renderVersions() {
        const box = q('nbshareVersionsBox');
        const select = q('nbshareVersionSelect');
        if (!box || !select) return;

        const list = (state.record && Array.isArray(state.record.notebooks))
            ? state.record.notebooks
            : [];

        select.innerHTML = '';
        if (!list.length) {
            box.style.display = 'none';
            return;
        }

        box.style.display = '';
        list.forEach((version, index) => {
            const option = document.createElement('option');
            option.value = String(index);
            option.textContent = (index === 0 ? 'Latest — ' : 'Version ' + (index + 1) + ' — ') +
                formatTime(version.saved_at);
            select.appendChild(option);
        });
    }

    function readForm() {
        const shortField = q('nbshareShortId');
        const slugField = q('nbshareTitleSlug');
        const tokenField = q('nbshareEditToken');
        const notesField = q('nbshareNotes');

        if (shortField) state.shortId = shortField.value.trim().toLowerCase();
        if (slugField) state.titleSlug = sanitizeTitleSlug(slugField.value);
        if (tokenField) state.editToken = sanitizeEditToken(tokenField.value);
        if (notesField) state.notes = notesField.value || '';
    }

    function hideConflict() {
        const box = q('nbshareConflict');
        if (!box) return;
        box.style.display = 'none';
        box.innerHTML = '';
    }

    // ============================================================
    // share modal
    // ============================================================
    function buildModal() {
        const icon = (typeof iconDictionaryNavbar !== 'undefined' && iconDictionaryNavbar.share)
            ? iconDictionaryNavbar.share
            : '';

        const modal = el('div', 'modal nbshare-modal');
        modal.id = 'nbshareModal';
        modal.innerHTML = `
            <div class="nbshare-dialog" role="dialog" aria-modal="true" aria-labelledby="nbshareDialogTitle">
                <button type="button" class="nbshare-close" id="nbshareClose" title="Close">&times;</button>
                <h3 class="nbshare-title" id="nbshareDialogTitle">
                    <span class="nbshare-title-icon">${icon}</span>
                    <span>Share notebook</span>
                </h3>

                <p class="nbshare-hint" id="nbshareModeHint"></p>
                <div class="nbshare-status" id="nbshareStatus"></div>

                <div class="nbshare-confirm" id="nbshareConfirm" style="display:none;"></div>

                <div class="nbshare-actions nbshare-actions-primary">
                    <button type="button" class="nbshare-btn" id="nbshareLoad">Load from database</button>
                    <button type="button" class="nbshare-btn nbshare-primary" id="nbshareUpdate">Upload</button>
                </div>
                <p class="nbshare-hint">
                    Load fetches the newest stored version; Upload stores a new clean snapshot.
                </p>

                <div class="nbshare-alerts">
                    <label><input type="checkbox" id="nbshareLoadAlert"> Ask before Load</label>
                    <label><input type="checkbox" id="nbshareUploadAlert"> Ask before Upload</label>
                </div>
                <p class="nbshare-hint">
                    Confirmation flags are stored in this notebook and in exported settings.
                </p>

                <div class="nbshare-actions">
                    <button type="button" class="nbshare-btn" id="nbshareCopyEditor">Copy editor link</button>
                    <button type="button" class="nbshare-btn" id="nbshareCopyPublic">Copy public link</button>
                    <button type="button" class="nbshare-btn" id="nbshareFork">Fork (create copy)</button>
                </div>

                <div class="nbshare-notice">
                    <strong>Shared notebooks are public web pages.</strong>
                    Do not include any sensitive personal information. The default hosting is provided by
                    Dominik Borovský; uploaded data and all traffic stay within the EU. The editor link
                    contains a secret token, so share it only with trustworthy people.
                </div>

                <label class="nbshare-label" for="nbshareShortId">Document ID (short_id)</label>
                <div class="nbshare-row">
                    <input type="text" id="nbshareShortId" readonly>
                    <button type="button" class="nbshare-secondary" id="nbshareNewId">New ID</button>
                </div>
                <p class="nbshare-hint">Public identifier in the link.</p>

                <label class="nbshare-label" for="nbshareTitleSlug">Title (optional)</label>
                <input type="text" id="nbshareTitleSlug" placeholder="linear-algebra"
                       autocomplete="off" spellcheck="false">
                <p class="nbshare-hint nbshare-hint-warn">
                    Diacritics and special characters are stripped during sharing. Untitled versions are
                    treated as drafts and are removed during the annual August cleanup.
                </p>
                <p class="nbshare-hint" id="nbshareSlugPreview"></p>

                <label class="nbshare-label" for="nbshareEditToken">Edit token</label>
                <div class="nbshare-row">
                    <input type="text" id="nbshareEditToken" autocomplete="off" spellcheck="false">
                    <button type="button" class="nbshare-secondary" id="nbshareNewToken">Random</button>
                </div>
                <p class="nbshare-hint" id="nbshareTokenHint"></p>

                <label class="nbshare-label" for="nbshareNotes">Notes</label>
                <textarea id="nbshareNotes" rows="3" placeholder="Free-form notes / changelog..."></textarea>
                <p class="nbshare-hint">Loaded from the database and saved with Upload.</p>

                <div class="nbshare-conflict" id="nbshareConflict" style="display:none;"></div>

                <div class="nbshare-versions" id="nbshareVersionsBox" style="display:none;">
                    <label class="nbshare-label" for="nbshareVersionSelect">Load a stored version</label>
                    <div class="nbshare-row">
                        <select id="nbshareVersionSelect"></select>
                        <button type="button" class="nbshare-secondary" id="nbshareLoadVersion">Load selected</button>
                    </div>
                </div>

                <details class="nbshare-advanced" id="nbshareAdvanced">
                    <summary>Advanced settings</summary>
                    <label class="nbshare-label" for="nbshareDbUrl">Database URL (PocketBase)</label>
                    <input type="url" id="nbshareDbUrl" placeholder="https://pb.example.org">
                    <label class="nbshare-label" for="nbshareCollection">Collection name</label>
                    <input type="text" id="nbshareCollection" placeholder="notebooks">
                    <label class="nbshare-label" for="nbshareTemplateUrl">Template URL</label>
                    <input type="url" id="nbshareTemplateUrl" placeholder="https://sage-sk.org/template/">
                    <p class="nbshare-hint">These three values are stored in this notebook and in exported
                        settings.</p>
                    <div class="nbshare-row">
                        <button type="button" class="nbshare-secondary" id="nbshareSaveAdvanced">
                            Save advanced settings
                        </button>
                        <button type="button" class="nbshare-secondary" id="nbshareDefaults">
                            Load defaults
                        </button>
                    </div>
                </details>
            </div>`;

        return modal;
    }

    function openModal() {
        let modal = q('nbshareModal');
        if (modal) {
            syncFields();
            return;
        }

        if (!state.shortId || !SHORT_ID_RE.test(state.shortId)) state.shortId = generateShortId();
        if (!state.record && !state.editToken) state.editToken = generateEditToken();

        modal = buildModal();
        document.body.appendChild(modal);

        const closeBtn = q('nbshareClose');
        if (closeBtn) closeBtn.onclick = closeModal;

        modal.addEventListener('click', function (event) {
            if (event.target === modal) closeModal();
        });

        window.__nbshareEscHandler = function (event) {
            if (event.key === 'Escape') closeModal();
        };
        document.addEventListener('keydown', window.__nbshareEscHandler);

        wireModal();
        syncFields();
        hideConflict();
        hideConfirm();
        setStatus('');

        if (!window.SHARE_DB_URL) {
            const advanced = q('nbshareAdvanced');
            if (advanced) advanced.open = true;
            setStatus('Enter the PocketBase URL in Advanced settings to enable sharing.', 'warning');
        }
    }

    function closeModal() {
        const modal = q('nbshareModal');
        if (modal) modal.remove();
        if (window.__nbshareEscHandler) {
            document.removeEventListener('keydown', window.__nbshareEscHandler);
            window.__nbshareEscHandler = null;
        }
    }

    function wireModal() {
        const slugField = q('nbshareTitleSlug');
        if (slugField) {
            slugField.addEventListener('input', updateSlugPreview);
            slugField.addEventListener('blur', function () {
                this.value = sanitizeTitleSlug(this.value);
                state.titleSlug = this.value;
                updateSlugPreview();
                refreshUi();
            });
        }

        const tokenField = q('nbshareEditToken');
        if (tokenField) {
            tokenField.addEventListener('input', function () {
                const cleaned = sanitizeEditToken(this.value);
                if (this.value !== cleaned) this.value = cleaned;
                state.editToken = cleaned;
                refreshUi();
            });
        }

        const notesField = q('nbshareNotes');
        if (notesField) {
            notesField.addEventListener('input', function () {
                state.notes = this.value || '';
            });
        }

        const newIdBtn = q('nbshareNewId');
        if (newIdBtn) {
            newIdBtn.onclick = function () {
                if (state.record) return;
                state.shortId = generateShortId();
                const field = q('nbshareShortId');
                if (field) field.value = state.shortId;
                setStatus('New document ID generated.', 'info');
            };
        }

        const randomBtn = q('nbshareNewToken');
        if (randomBtn) {
            randomBtn.onclick = function () {
                state.editToken = generateEditToken();
                const field = q('nbshareEditToken');
                if (field) field.value = state.editToken;
                refreshUi();
                setStatus('New random edit token generated.', 'info');
            };
        }

        const copyEditorBtn = q('nbshareCopyEditor');
        if (copyEditorBtn) copyEditorBtn.onclick = () => onCopyLink(true);

        const copyPublicBtn = q('nbshareCopyPublic');
        if (copyPublicBtn) copyPublicBtn.onclick = () => onCopyLink(false);

        const updateBtn = q('nbshareUpdate');
        if (updateBtn) updateBtn.onclick = () => onUpdate(false);

        const loadBtn = q('nbshareLoad');
        if (loadBtn) loadBtn.onclick = () => onLoad();

        const loadAlertBox = q('nbshareLoadAlert');
        if (loadAlertBox) {
            loadAlertBox.onchange = function () {
                window.SHARE_LOAD_ALERT = !!this.checked;
                setStatus('Load confirmation ' + (this.checked ? 'enabled' : 'disabled') +
                    '. Save the notebook (Ctrl+S) to keep this setting.', 'info');
            };
        }

        const uploadAlertBox = q('nbshareUploadAlert');
        if (uploadAlertBox) {
            uploadAlertBox.onchange = function () {
                window.SHARE_UPLOAD_ALERT = !!this.checked;
                setStatus('Upload confirmation ' + (this.checked ? 'enabled' : 'disabled') +
                    '. Save the notebook (Ctrl+S) to keep this setting.', 'info');
            };
        }

        const forkBtn = q('nbshareFork');
        if (forkBtn) forkBtn.onclick = onFork;

        const loadVersionBtn = q('nbshareLoadVersion');
        if (loadVersionBtn) loadVersionBtn.onclick = onLoadVersion;

        const saveAdvancedBtn = q('nbshareSaveAdvanced');
        if (saveAdvancedBtn) saveAdvancedBtn.onclick = onSaveAdvanced;

        const defaultsBtn = q('nbshareDefaults');
        if (defaultsBtn) defaultsBtn.onclick = onLoadDefaults;
    }

    // ============================================================
    // modal actions
    // ============================================================
    async function onCopyLink(withToken) {
        readForm();
        const slug = sanitizeTitleSlug(state.titleSlug);
        const token = withToken ? sanitizeEditToken(state.editToken) : '';

        if (withToken && !EDIT_TOKEN_RE.test(token)) {
            setStatus('A valid edit token (6–32 characters) is required for the editor link.', 'error');
            return;
        }

        const url = buildShareLink(state.shortId, slug, token);
        try {
            await copyText(url);
            let suffix = '';
            if (!state.record) {
                suffix = ' Publish the notebook first (Upload) so the link resolves.';
            } else if (withToken && state.persistedToken && token !== state.persistedToken) {
                suffix = ' Press Upload to apply the new edit token on the server.';
            }
            setStatus('Link copied.' + suffix + ' ' + url, 'success');
        } catch (e) {
            setStatus('Could not copy automatically. Here is the link: ' + url, 'warning');
        }
    }

    function onSaveAdvanced() {
        const urlField = q('nbshareDbUrl');
        const collField = q('nbshareCollection');
        const tplField = q('nbshareTemplateUrl');

        const dbUrl = urlField ? urlField.value.trim().replace(/\/+$/, '') : '';
        if (dbUrl && !/^https?:\/\//i.test(dbUrl)) {
            setStatus('Database URL must start with http:// or https://.', 'error');
            return;
        }

        window.SHARE_DB_URL = dbUrl;
        window.SHARE_COLLECTION = (collField && collField.value.trim()) ? collField.value.trim() : 'notebooks';
        window.SHARE_TEMPLATE_URL = tplField ? tplField.value.trim() : '';

        setStatus(
            'Advanced settings applied. Save the notebook (Ctrl+S) to keep them permanently.',
            'success'
        );
    }

    // Restore the connection settings captured from the notebook's SHARE_* values.
    function onLoadDefaults() {
        const dbField = q('nbshareDbUrl');
        const collField = q('nbshareCollection');
        const tplField = q('nbshareTemplateUrl');

        const dbUrl = SHARE_DEFAULTS.dbUrl || '';
        const collection = SHARE_DEFAULTS.collection || 'notebooks';
        const templateUrl = SHARE_DEFAULTS.templateUrl || '';

        if (dbField) dbField.value = dbUrl;
        if (collField) collField.value = collection;
        if (tplField) tplField.value = templateUrl;

        window.SHARE_DB_URL = dbUrl;
        window.SHARE_COLLECTION = collection;
        window.SHARE_TEMPLATE_URL = templateUrl;

        refreshUi();
        setStatus('Default sharing settings restored. Save the notebook (Ctrl+S) to keep them.', 'success');
    }

    // Load the newest stored version from the database (no page refresh needed).
    async function onLoad() {
        if (state.busy) return;

        readForm();
        hideConflict();
        hideConfirm();

        if (!SHORT_ID_RE.test(state.shortId)) {
            setStatus('The document ID must be exactly 6 lowercase letters or digits.', 'error');
            return;
        }
        if (!window.SHARE_DB_URL) {
            setStatus('Share database URL is not configured. Open Advanced settings and enter the PocketBase URL.',
                'error');
            return;
        }

        state.busy = true;
        refreshUi();

        try {
            setStatus('Fetching the latest version…', 'info');
            const record = await getRecordByShortId(state.shortId);

            if (!record) {
                setStatus('No shared notebook was found for this ID.', 'error');
                return;
            }

            const versions = Array.isArray(record.notebooks) ? record.notebooks : [];
            const latest = versions.length ? versions[0] : null;
            if (!latest || !latest.notebook) {
                setStatus('The shared record does not contain any notebook version.', 'error');
                return;
            }

            const applyLatest = function () {
                state.record = record;
                state.titleSlug = record.title_slug || state.titleSlug || '';
                state.origin = record.origin || '';
                state.notes = record.notes || '';
                state.loadedSavedAt = latest.saved_at ? String(latest.saved_at) : latestSavedAt(record);

                loadNotebookObject(latest.notebook);
                syncFields();
                renderVersions();
                setStatus('Loaded the latest version from ' + formatTime(state.loadedSavedAt) + '.', 'success');
            };

            if (alertsEnabled('load')) {
                state.busy = false;
                refreshUi();

                const lines = [
                    'Last version in the database: ' +
                        formatTime(latest.saved_at || latestSavedAt(record)) + '.'
                ];
                if (record.notes) lines.push('Notes: ' + record.notes);
                else lines.push('No author notes were stored with this version.');
                lines.push('The current worksheet content will be replaced.');

                showConfirm({
                    title: 'Load the latest version?',
                    lines: lines,
                    notes: record.notes || '',
                    confirmLabel: 'Load',
                    onConfirm: applyLatest
                });
                setStatus('Confirm the load to replace the worksheet with the latest version.', 'warning');
                return;
            }

            applyLatest();
        } catch (err) {
            console.error('[nbshare] load failed', err);
            setStatus('Load failed: ' + err.message, 'error');
        } finally {
            state.busy = false;
            refreshUi();
        }
    }

    // Confirmation shown before Upload (last DB version date + editable notes).
    function showUploadConfirm(remote) {
        const lastSaved = remote ? latestSavedAt(remote) : '';
        const lines = remote
            ? [
                'The last version in the database is from ' + formatTime(lastSaved) + '.',
                remote.notes ? 'Its notes: ' + remote.notes : 'No author notes were stored with that version.',
                'This upload becomes the newest version (' + SHARE_MAX_VERSIONS + ' versions are kept).'
            ]
            : [
                'No version exists in the database yet — this will publish the notebook.',
                'The upload becomes version 1 of ' + SHARE_MAX_VERSIONS + ' stored versions.'
            ];

        showConfirm({
            title: remote ? 'Upload a new version?' : 'Publish this notebook?',
            lines: lines,
            notes: state.notes || '',
            notesEditable: true,
            notesLabel: 'Notes saved with this upload',
            confirmLabel: remote ? 'Upload' : 'Publish',
            onConfirm: function (editedNotes) {
                if (typeof editedNotes === 'string') {
                    state.notes = editedNotes;
                    const field = q('nbshareNotes');
                    if (field) field.value = editedNotes;
                }
                onUpdate(false, true);
            }
        });
        setStatus('Confirm the upload to send a new snapshot.', 'warning');
    }

    function onLoadVersion() {
        const select = q('nbshareVersionSelect');
        if (!select || !state.record) return;

        const list = Array.isArray(state.record.notebooks) ? state.record.notebooks : [];
        const version = list[parseInt(select.value, 10)];
        if (!version || !version.notebook) {
            setStatus('That version is not available.', 'error');
            return;
        }

        const label = formatTime(version.saved_at);

        const applyVersion = function () {
            readForm(); // keep the user's form values
            loadNotebookObject(version.notebook);
            if (version.saved_at) state.loadedSavedAt = String(version.saved_at);
            setStatus('Loaded version from ' + label + '.', 'success');
        };

        if (alertsEnabled('load')) {
            const lines = [
                'Version from ' + label + '.',
                state.record.notes ? 'Notes: ' + state.record.notes
                    : 'No author notes were stored with this record.',
                'The current worksheet content will be replaced.'
            ];
            showConfirm({
                title: 'Load this stored version?',
                lines: lines,
                notes: state.record.notes || '',
                confirmLabel: 'Load',
                onConfirm: applyVersion
            });
            return;
        }

        applyVersion();
    }

    function showConflict(remote) {
        const box = q('nbshareConflict');
        if (!box) return;

        box.innerHTML = '';
        box.style.display = '';

        box.appendChild(el('div', 'nbshare-conflict-title', 'Remote changes detected'));
        box.appendChild(el(
            'p',
            'nbshare-conflict-text',
            'This notebook was changed on another device after the version you loaded (' +
            formatTime(state.loadedSavedAt) + '). The current remote version is from ' +
            formatTime(latestSavedAt(remote)) + '. Compare it before overwriting, or create a fork.'
        ));

        const link = el('a', 'nbshare-conflict-link', 'Open the current remote version ↗');
        link.href = buildShareLink(remote.short_id, remote.title_slug || '', '');
        link.target = '_blank';
        link.rel = 'noopener noreferrer';

        const buttons = el('div', 'nbshare-conflict-actions');

        const overwrite = el('button', 'nbshare-btn nbshare-danger', 'Overwrite anyway');
        overwrite.type = 'button';
        overwrite.onclick = function () { hideConflict(); onUpdate(true, true); };

        const fork = el('button', 'nbshare-btn', 'Fork instead');
        fork.type = 'button';
        fork.onclick = function () { hideConflict(); onFork(); };

        const cancel = el('button', 'nbshare-btn', 'Cancel');
        cancel.type = 'button';
        cancel.onclick = hideConflict;

        buttons.appendChild(overwrite);
        buttons.appendChild(fork);
        buttons.appendChild(cancel);

        box.appendChild(link);
        box.appendChild(buttons);
        box.scrollIntoView({ block: 'nearest' });
    }

    // ============================================================
    // publish / update
    // ============================================================
    async function onUpdate(force, confirmed) {
        if (state.busy) return;

        readForm();
        hideConflict();
        hideConfirm();

        if (!SHORT_ID_RE.test(state.shortId)) {
            setStatus('The document ID must be exactly 6 lowercase letters or digits.', 'error');
            return;
        }
        if (!EDIT_TOKEN_RE.test(state.editToken)) {
            setStatus('The edit token must contain 6–32 characters (A–Z, a–z, 0–9, _).', 'error');
            return;
        }
        if (state.record && !state.persistedToken) {
            setStatus('You are viewing a public link without an edit token. Use Fork to create your own copy.',
                'error');
            return;
        }

        state.busy = true;
        refreshUi();

        try {
            if (!state.record) {
                // First publish (or re-publish after a deletion)
                if (!confirmed && alertsEnabled('upload')) {
                    state.busy = false;
                    refreshUi();
                    showUploadConfirm(null);
                    return;
                }

                setStatus('Preparing a clean snapshot…', 'info');
                const snapshot = await createSnapshot();

                setStatus('Publishing…', 'info');
                const payload = {
                    short_id: state.shortId,
                    title_slug: state.titleSlug,
                    notebooks: [snapshot],
                    edit_token: state.editToken,
                    notes: state.notes,
                    origin: state.origin || ''
                };

                state.record = await createRecordWithUniqueId(payload);
                state.persistedToken = state.editToken;
                state.loadedSavedAt = snapshot.saved_at;
                updateAddressHash();

                setStatus('Published. The public link is now live.', 'success');
            } else {
                // Fetch the remote record first: used both for the conflict check
                // and to prepend our snapshot to the latest DB array.
                setStatus('Checking the remote version…', 'info');
                const remote = await getRecordByShortId(state.shortId);

                if (!remote) {
                    state.record = null;
                    state.persistedToken = '';
                    renderVersions();
                    refreshUi();
                    setStatus('The shared record was deleted. Press Upload again to create a new one.', 'error');
                    return;
                }

                if (!confirmed && alertsEnabled('upload')) {
                    state.busy = false;
                    refreshUi();
                    showUploadConfirm(remote);
                    return;
                }

                const remoteSavedAt = latestSavedAt(remote);
                if (!force && state.loadedSavedAt && remoteSavedAt &&
                    remoteSavedAt !== state.loadedSavedAt) {
                    showConflict(remote);
                    setStatus('Remote changes detected — choose how to continue.', 'warning');
                    return;
                }

                setStatus('Preparing a clean snapshot…', 'info');
                const snapshot = await createSnapshot();

                const remoteVersions = Array.isArray(remote.notebooks) ? remote.notebooks : [];
                const notebooks = [snapshot].concat(remoteVersions).slice(0, SHARE_MAX_VERSIONS);

                const payload = {
                    title_slug: state.titleSlug,
                    notebooks: notebooks,
                    notes: state.notes
                };

                // The edit token may be changed only together with a valid old token.
                if (state.persistedToken && state.editToken !== state.persistedToken) {
                    payload.edit_token = state.editToken;
                }

                setStatus('Saving…', 'info');
                state.record = await patchRecord(remote.id, state.persistedToken, payload);
                state.persistedToken = state.editToken;
                state.loadedSavedAt = snapshot.saved_at;
                updateAddressHash();

                setStatus('Saved. ' + notebooks.length + ' version(s) stored.', 'success');
            }

            syncFields();
        } catch (err) {
            console.error('[nbshare] update failed', err);
            setStatus('Upload failed: ' + err.message, 'error');
        } finally {
            state.busy = false;
            refreshUi();
        }
    }

    // ============================================================
    // fork (create copy)
    // ============================================================
    async function onFork() {
        if (state.busy) return;

        readForm();
        hideConflict();

        state.busy = true;
        refreshUi();

        try {
            setStatus('Preparing a clean snapshot…', 'info');
            const snapshot = await createSnapshot();

            const newToken = generateEditToken();
            const origin = (state.record && state.record.short_id)
                ? state.record.short_id
                : (state.origin || '');

            const payload = {
                short_id: generateShortId(),
                title_slug: '',              // forks start as untitled drafts
                notebooks: [snapshot],
                edit_token: newToken,
                notes: '',
                origin: origin
            };

            setStatus('Creating the fork…', 'info');
            const record = await createRecordWithUniqueId(payload);

            state.record = record;
            state.shortId = record.short_id;
            state.editToken = newToken;
            state.persistedToken = newToken;
            state.titleSlug = '';
            state.notes = record.notes || '';
            state.origin = record.origin || origin;
            state.loadedSavedAt = snapshot.saved_at;

            updateAddressHash();
            syncFields();
            setStatus(
                'Fork created (untitled). Add a title and press Upload to keep it permanently.',
                'success'
            );
        } catch (err) {
            console.error('[nbshare] fork failed', err);
            setStatus('Fork failed: ' + err.message, 'error');
        } finally {
            state.busy = false;
            refreshUi();
        }
    }

    // ============================================================
    // automatic load from the URL hash
    // ============================================================
    async function autoLoadFromHash() {
        const parsed = parseHash(window.location.hash);
        if (!parsed) return;

        state.shortId = parsed.shortId;
        state.titleSlug = parsed.titleSlug;
        state.editToken = parsed.editToken;
        state.persistedToken = parsed.editToken;

        if (!window.SHARE_DB_URL) {
            showToast('Shared notebook link detected', [
                'No PocketBase database URL is configured in this notebook.',
                'Open Share → Advanced settings and enter the database URL.'
            ]);
            return;
        }

        const showOverlay = typeof showLoadingOverlay === 'function' ? showLoadingOverlay : null;
        const hideOverlay = typeof hideLoadingOverlay === 'function' ? hideLoadingOverlay : null;
        if (showOverlay) showOverlay();

        try {
            const record = await getRecordByShortId(parsed.shortId);

            if (!record) {
                showToast('Shared notebook not found', [
                    'No record with ID "' + parsed.shortId + '" exists in the database.',
                    'The author may not have published this notebook yet.'
                ]);
                return;
            }

            state.record = record;
            state.titleSlug = record.title_slug || parsed.titleSlug || '';
            state.origin = record.origin || '';
            state.notes = record.notes || '';

            if (!parsed.editToken) {
                state.editToken = '';
                state.persistedToken = '';
            }

            state.loadedSavedAt = latestSavedAt(record);

            const versions = Array.isArray(record.notebooks) ? record.notebooks : [];
            if (versions.length && versions[0] && versions[0].notebook) {
                loadNotebookObject(versions[0].notebook);
            }

            // The top-left toast (and its "someone else may be editing" warning) is
            // only relevant for editor links. Public links load silently.
            if (parsed.editToken) {
                showToast('Shared notebook loaded', [
                    'Last modified: ' + formatTime(state.loadedSavedAt),
                    'Note: someone else may be working on a version that has not been uploaded yet. ' +
                    'Check with the author before overwriting.'
                ]);
            }

            if (q('nbshareModal')) syncFields();
        } catch (err) {
            console.error('[nbshare] auto-load failed', err);
            showToast('Could not load the shared notebook', [err.message]);
        } finally {
            if (hideOverlay) hideOverlay();
        }
    }

    function initFromUrl() {
        if (state.autoLoaded) return;
        state.autoLoaded = true;
        autoLoadFromHash();
    }

    // Older runners (e.g. nbrunner24.js in already exported notebooks) do not
    // create the Share button, so add it here when it is missing.
    function installShareButton() {
        const navbar = document.getElementById('navbar');
        if (!navbar || document.getElementById('shareButton')) return;

        const button = document.createElement('button');
        button.id = 'shareButton';
        button.innerHTML = (typeof iconDictionaryNavbar !== 'undefined' && iconDictionaryNavbar.share)
            ? iconDictionaryNavbar.share
            : 'Share';
        button.title = 'Share notebook (PocketBase)';
        button.onclick = openModal;

        const exportButton = document.getElementById('exportCells');
        if (exportButton && exportButton.parentNode === navbar) {
            navbar.insertBefore(button, exportButton);
        } else {
            navbar.appendChild(button);
        }
    }

    function boot() {
        captureShareDefaults();
        installShareButton();
        initFromUrl();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        setTimeout(boot, 0);
    }
    window.addEventListener('load', function () {
        setTimeout(boot, 0);
        setTimeout(installShareButton, 400);
    });
    window.addEventListener('hashchange', function () {
        state.autoLoaded = false;
        initFromUrl();
    });

    // ---- keyboard shortcuts: Alt+L loads, Alt+U uploads -------------------
    // CodeMirror is skipped so typing inside a Sage cell is never hijacked.
    document.addEventListener('keydown', function (event) {
        if (!event.altKey || event.ctrlKey || event.metaKey) return;

        const target = event.target;
        const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
        if (document.querySelector('.CodeMirror-focused')) return;

        if (event.code === 'KeyL') {
            event.preventDefault();
            openModal();
            onLoad();
        } else if (event.code === 'KeyU') {
            event.preventDefault();
            openModal();
            onUpdate(false);
        }
    });

    // ============================================================
    // public API
    // ============================================================
    window.nbshareOpenModal = openModal;
    window.nbshareCloseModal = closeModal;
    window.nbshareParseHash = parseHash;
    window.nbshareSanitizeTitleSlug = sanitizeTitleSlug;
    window.nbshareSanitizeEditToken = sanitizeEditToken;
    window.nbshareBuildLink = buildShareLink;
    window.nbshareFormatTime = formatTime;
    window.nbshareLoadLatest = onLoad;
    window.nbshareUpload = function () { onUpdate(false); };
})();
