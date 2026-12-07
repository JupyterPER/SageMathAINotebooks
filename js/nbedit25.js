// ============================================================
// EDIT BAR — Undo / Redo / History / Find & Replace
// ============================================================
// One navbar button opens a bottom bar (styled like the Bulk actions
// toolbar) that hosts Undo, Redo, Edit History and notebook-wide
// Find & Replace. Replaces the former standalone Undo / Redo buttons.
//
// Depends on (loaded earlier):
//   nbrunner25.js  — nbBuildFindRegex / nbFindMatches / nbExpandReplacement,
//                    getCellContent(), window.NotebookHistory (with
//                    getCellCount/getCellAt/indexOfCell/setCellContentAt)
// ============================================================

(function () {
    'use strict';

    const EDIT_ICON =
        '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" ' +
        'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
        'stroke-linejoin="round" class="icon icon-tabler icons-tabler-outline icon-tabler-pencil">' +
        '<path stroke="none" d="M0 0h24v24H0z" fill="none"/>' +
        '<path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4" />' +
        '<path d="M13.5 6.5l4 4" /></svg>';

    const state = {
        open: false,
        matches: [],
        index: -1,
        anchor: null,
        marks: [],
        options: { caseSensitive: false, wholeWord: false, regex: false, selectedOnly: false }
    };
    window.nbeditState = state;

    // ---------- tiny helpers -------------------------------------------------
    function q(id) { return document.getElementById(id); }
    function hist() { return window.NotebookHistory || null; }
    function cellCount() { const h = hist(); return h && h.getCellCount ? h.getCellCount() : 0; }
    function cellAt(i) { const h = hist(); return h && h.getCellAt ? h.getCellAt(i) : null; }
    function indexOfCell(cell) { const h = hist(); return h && h.indexOfCell ? h.indexOfCell(cell) : -1; }
    function setCellContentAt(i, text) {
        const h = hist();
        if (h && h.setCellContentAt) h.setCellContentAt(i, text);
    }
    function pushHistory(cmd) {
        const h = hist();
        if (h && h.push) h.push(cmd);
    }
    function cellText(cell) {
        if (typeof window.getCellContent === 'function') return window.getCellContent(cell);
        const h = hist();
        const i = indexOfCell(cell);
        return (h && h.getCellContentAt) ? h.getCellContentAt(i) : '';
    }
    function cellCM(cell) {
        if (!cell) return null;
        if (cell.cmEditor && typeof cell.cmEditor.getValue === 'function') return cell.cmEditor;
        const cm = cell.querySelector('.sagecell_input .CodeMirror') || cell.querySelector('.CodeMirror');
        return (cm && cm.CodeMirror) ? cm.CodeMirror : null;
    }
    function posToLineCh(text, index) {
        const lines = text.slice(0, index).split('\n');
        return { line: lines.length - 1, ch: lines[lines.length - 1].length };
    }
    function allCells() {
        if (typeof window.getAllBulkCells === 'function') return window.getAllBulkCells();
        const ws = document.querySelector('.nb-worksheet');
        return Array.from((ws || document).querySelectorAll('.nb-cell'));
    }
    function selectedCells() {
        return allCells().filter(c => c.classList.contains('cell-bulk-selected'));
    }
    function findCells() {
        if (state.options.selectedOnly) {
            const sel = selectedCells();
            if (sel.length) return sel;
        }
        return allCells();
    }
    function setStatus(text) {
        const el = q('nbeditStatus');
        if (el) el.textContent = text || '';
    }

    // ---------- styles -------------------------------------------------------
    function ensureStyles() {
        if (q('nb-edit-styles')) return;
        const style = document.createElement('style');
        style.id = 'nb-edit-styles';
        style.textContent = `
#edit-action-toolbar {
    position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
    z-index: 9986; display: none; flex-direction: column; gap: 8px;
    max-width: 96%; padding: 8px 12px;
    background: var(--navbar-background, #fff);
    border: 1px solid var(--main-color, #4CAF50);
    border-radius: 8px; font-size: 13px;
}
#edit-action-toolbar .nbedit-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: center; }
#edit-action-toolbar .nbedit-btn { padding: 6px 10px; border: none; border-radius: 4px; background: var(--main-color, #4CAF50); color: #fff; cursor: pointer; font-size: 12px; transition: opacity .15s, background-color .15s; }
#edit-action-toolbar .nbedit-btn:hover:not(:disabled) { opacity: .85; }
#edit-action-toolbar .nbedit-btn:disabled { background: #b9c0c6; cursor: not-allowed; }
#edit-action-toolbar .nbedit-close { background: #607d8b; }
#edit-action-toolbar .nbedit-toggle[aria-pressed="true"] { background: #286090; }
#edit-action-toolbar input[type="text"] { padding: 5px 8px; border: 1px solid #ccc; border-radius: 4px; font-size: 12px; min-width: 170px; }
#edit-action-toolbar .nbedit-find-row { display: none; }
#edit-action-toolbar.find-open .nbedit-find-row { display: flex; }
#edit-action-toolbar .nbedit-status { color: var(--text-color, #333); font-size: 12px; white-space: nowrap; min-width: 70px; text-align: center; }
.cm-find-match { background: #ffe58a; }
.cm-find-current { background: #ffb347; }
`;
        document.head.appendChild(style);
    }

    // ---------- small UI builders --------------------------------------------
    function mkBtn(label, title, onClick, extraClass) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'nbedit-btn ' + (extraClass || '');
        b.textContent = label;
        b.title = title || label;
        b.onclick = onClick;
        return b;
    }

    function mkIconBtn(html, title, onClick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'nbedit-btn';
        b.innerHTML = html;
        b.title = title || '';
        b.onclick = onClick;
        return b;
    }

    function buildPanel() {
        if (q('edit-action-toolbar')) return q('edit-action-toolbar');

        const panel = document.createElement('div');
        panel.id = 'edit-action-toolbar';

        const row1 = document.createElement('div');
        row1.className = 'nbedit-row';

        const undoBtn = mkIconBtn(
            '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10H8"/></svg>',
            'Undo (Ctrl+Z)',
            function () { const h = hist(); if (h) h.undo(); }
        );
        undoBtn.id = 'undoButton';

        const redoBtn = mkIconBtn(
            '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 14l5-5-5-5"/><path d="M20 9H9a5 5 0 0 0 0 10h8"/></svg>',
            'Redo (Ctrl+Shift+Z)',
            function () { const h = hist(); if (h) h.redo(); }
        );
        redoBtn.id = 'redoButton';

        row1.appendChild(undoBtn);
        row1.appendChild(redoBtn);
        row1.appendChild(mkBtn('History', 'Show / hide the edit-history panel', function () {
            if (typeof window.toggleHistoryPanel === 'function') window.toggleHistoryPanel();
            else {
                const p = q('history-panel');
                if (p) p.style.display = (p.style.display === 'none') ? 'flex' : 'none';
            }
        }));
        row1.appendChild(mkBtn('Find', 'Find in notebook (Ctrl+F)', function () { openFind(false); }));
        row1.appendChild(mkBtn('Replace', 'Find & replace (Ctrl+H)', function () { openFind(true); }));
        row1.appendChild(mkBtn('\u00d7', 'Close the Edit bar', hide, 'nbedit-close'));

        const row2 = document.createElement('div');
        row2.className = 'nbedit-row nbedit-find-row';

        const findInput = document.createElement('input');
        findInput.type = 'text';
        findInput.id = 'nbeditFindInput';
        findInput.placeholder = 'Find\u2026';
        findInput.autocomplete = 'off';
        findInput.spellcheck = false;

        const replaceInput = document.createElement('input');
        replaceInput.type = 'text';
        replaceInput.id = 'nbeditReplaceInput';
        replaceInput.placeholder = 'Replace with\u2026';
        replaceInput.autocomplete = 'off';
        replaceInput.spellcheck = false;

        const optCase  = mkBtn('Aa',  'Match case',                    function () { toggleOption('caseSensitive', optCase); }, 'nbedit-toggle');
        const optWord  = mkBtn('ab|', 'Whole word',                    function () { toggleOption('wholeWord', optWord); }, 'nbedit-toggle');
        const optRegex = mkBtn('.*',  'Regular expression',            function () { toggleOption('regex', optRegex); }, 'nbedit-toggle');
        const optSel   = mkBtn('Sel', 'Search only in selected cells', function () { toggleOption('selectedOnly', optSel); }, 'nbedit-toggle');
        [optCase, optWord, optRegex, optSel].forEach(function (b) { b.setAttribute('aria-pressed', 'false'); });

        const prevBtn = mkBtn('\u2039', 'Previous match (Shift+Enter)', function () { step(-1); });
        const nextBtn = mkBtn('\u203a', 'Next match (Enter)', function () { step(1); });
        const replBtn = mkBtn('Replace', 'Replace the current match', replaceCurrent);
        const allBtn  = mkBtn('Replace all', 'Replace every match', replaceAll);

        const statusEl = document.createElement('span');
        statusEl.className = 'nbedit-status';
        statusEl.id = 'nbeditStatus';

        row2.appendChild(findInput);
        row2.appendChild(optCase);
        row2.appendChild(optWord);
        row2.appendChild(optRegex);
        row2.appendChild(optSel);
        row2.appendChild(prevBtn);
        row2.appendChild(nextBtn);
        row2.appendChild(replaceInput);
        row2.appendChild(replBtn);
        row2.appendChild(allBtn);
        row2.appendChild(statusEl);

        findInput.addEventListener('input', function () {
            state.index = -1;
            state.anchor = null;
            refreshMatches();
        });
        findInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
            else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
        });
        replaceInput.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') { e.preventDefault(); replaceCurrent(); }
            else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
        });

        panel.appendChild(row1);
        panel.appendChild(row2);
        document.body.appendChild(panel);
        return panel;
    }

    // ---------- find / replace engine ----------------------------------------
    function toggleOption(key, btn) {
        state.options[key] = !state.options[key];
        if (key === 'selectedOnly' && state.options.selectedOnly && !selectedCells().length) {
            state.options.selectedOnly = false;
            setStatus('Select cells first (Bulk actions)');
        }
        if (btn) btn.setAttribute('aria-pressed', state.options[key] ? 'true' : 'false');
        state.index = -1;
        state.anchor = null;
        refreshMatches();
    }

    function currentRegex() {
        const input = q('nbeditFindInput');
        const query = input ? input.value : '';
        if (!query) return null;
        if (typeof window.nbBuildFindRegex !== 'function') return null;
        return window.nbBuildFindRegex(query, state.options);
    }

    function replacementValue() {
        const input = q('nbeditReplaceInput');
        const raw = input ? input.value : '';
        // In literal mode "$" must not expand to capture groups.
        return state.options.regex ? raw : raw.replace(/\$/g, '$$$$');
    }

    function clearMarks() {
        state.marks.forEach(function (m) { try { m.clear(); } catch (e) {} });
        state.marks = [];
    }

    function refreshMatches() {
        clearMarks();
        state.matches = [];
        const regex = currentRegex();
        if (!regex) { setStatus(''); return; }

        findCells().forEach(function (cell) {
            const idx = indexOfCell(cell);
            if (idx < 0) return;
            const text = cellText(cell);
            window.nbFindMatches(text, regex).forEach(function (m, ordinal) {
                state.matches.push({
                    cellIndex: idx,
                    ordinal: ordinal,
                    start: m.start,
                    end: m.end,
                    text: m.text
                });
            });
        });

        if (state.index >= state.matches.length) state.index = -1;
        updateStatus();
    }

    function updateStatus() {
        if (!currentRegex()) { setStatus(''); return; }
        const n = state.matches.length;
        if (!n) { setStatus('No matches'); return; }
        setStatus((state.index >= 0 ? (state.index + 1) + ' of ' : '') + n + (n === 1 ? ' match' : ' matches'));
    }

    function step(direction) {
        if (!currentRegex()) { setStatus('Type something to find'); return; }
        if (!state.matches.length) refreshMatches();
        const n = state.matches.length;
        if (!n) { setStatus('No matches'); return; }

        if (state.index < 0 && state.anchor) {
            const a = state.anchor;
            state.anchor = null;
            let pos = -1;
            for (let i = 0; i < n; i++) {
                const m = state.matches[i];
                if (m.cellIndex > a.cellIndex || (m.cellIndex === a.cellIndex && m.start >= a.offset)) {
                    pos = i; break;
                }
            }
            state.index = pos < 0 ? 0 : pos;
        } else if (state.index < 0) {
            state.index = direction > 0 ? 0 : n - 1;
        } else {
            state.index = (state.index + direction + n) % n;
        }

        revealMatch(state.index);
        updateStatus();
    }

    function revealMatch(i) {
        clearMarks();
        const match = state.matches[i];
        if (!match) return;

        const cell = cellAt(match.cellIndex);
        if (!cell) return;

        // Markdown cells in view mode hide CodeMirror — switch them to edit mode
        // first (same trick the Table of Contents uses for header jumps).
        if (cell.classList.contains('nb-markdown-cell')) {
            const toggleBtn = cell.querySelector('.control-bar button:first-child');
            if (toggleBtn && String(toggleBtn.textContent).trim() === 'Edit') {
                toggleBtn.click();
                setTimeout(function () { revealMatch(i); }, 260);
                return;
            }
        }

        const cm = cellCM(cell);
        const text = cellText(cell);
        const from = posToLineCh(text, match.start);
        const to = posToLineCh(text, match.end);

        if (cm && typeof cm.markText === 'function') {
            try {
                state.marks.push(cm.markText(from, to, { className: 'cm-find-current' }));
                if (typeof cm.setSelection === 'function') cm.setSelection(from, to);
                if (typeof cm.scrollIntoView === 'function') cm.scrollIntoView({ from: from, to: to }, 60);
            } catch (e) { /* ignore */ }
        }

        if (typeof window.customScrollToElement === 'function') window.customScrollToElement(cell);
        else if (cell.scrollIntoView) cell.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }

    function refreshTextDependents() {
        try {
            if (typeof window.removeSageCellNumbering === 'function') window.removeSageCellNumbering();
            if (typeof window.addSageCellNumbering === 'function') window.addSageCellNumbering();
            if (typeof window.updateTableOfContents === 'function') window.updateTableOfContents();
            else if (typeof window.createTableOfContents === 'function') window.createTableOfContents();
        } catch (e) { /* non-fatal */ }
    }

    function applySingleChange(index, before, after, label) {
        setCellContentAt(index, after);
        pushHistory({
            label: label || 'Replace',
            meta: { op: 'replace', index: index },
            undo: function () { setCellContentAt(index, before); refreshTextDependents(); },
            redo: function () { setCellContentAt(index, after); refreshTextDependents(); }
        });
        refreshTextDependents();
    }

    function replaceCurrent() {
        if (!hist()) { setStatus('Not available in this notebook'); return; }
        const regex = currentRegex();
        if (!regex) { setStatus('Type something to find'); return; }
        if (!state.matches.length) refreshMatches();
        if (!state.matches.length) { setStatus('No matches'); return; }

        if (state.index < 0) step(1);
        const match = state.matches[state.index];
        if (!match) return;

        const cell = cellAt(match.cellIndex);
        if (!cell) return;

        const text = cellText(cell);
        const cellMatches = window.nbFindMatches(text, regex);
        const target = cellMatches[match.ordinal];
        if (!target) { refreshMatches(); return; }

        const inserted = window.nbExpandReplacement(target, regex, replacementValue());
        const after = text.slice(0, target.start) + inserted + text.slice(target.end);

        applySingleChange(match.cellIndex, text, after, 'Replace');

        state.index = -1;
        state.anchor = { cellIndex: match.cellIndex, offset: target.start + inserted.length };
        refreshMatches();
        step(1);   // jump to the next occurrence after the replaced text
    }

    function replaceAll() {
        if (!hist()) { setStatus('Not available in this notebook'); return; }
        const regex = currentRegex();
        if (!regex) { setStatus('Type something to find'); return; }

        const replacement = replacementValue();
        const changes = [];

        findCells().forEach(function (cell) {
            const idx = indexOfCell(cell);
            if (idx < 0) return;
            const before = cellText(cell);
            const after = before.replace(regex, replacement);
            if (after !== before) changes.push({ index: idx, before: before, after: after });
        });

        if (!changes.length) { setStatus('No matches'); return; }

        const h = hist();
        if (h) h.suspended = true;
        try {
            changes.forEach(function (c) { setCellContentAt(c.index, c.after); });
        } finally {
            if (h) h.suspended = false;
        }

        pushHistory({
            label: 'Replace all',
            meta: { op: 'replace', cells: changes.length },
            undo: function () {
                changes.forEach(function (c) { setCellContentAt(c.index, c.before); });
                refreshTextDependents();
            },
            redo: function () {
                changes.forEach(function (c) { setCellContentAt(c.index, c.after); });
                refreshTextDependents();
            }
        });

        refreshTextDependents();
        state.index = -1;
        state.anchor = null;
        refreshMatches();
        setStatus('Replaced in ' + changes.length + ' cell' + (changes.length === 1 ? '' : 's'));
    }

    // ---------- bar visibility -------------------------------------------------
    function closeFind() {
        state.open = false;
        state.matches = [];
        state.index = -1;
        state.anchor = null;
        clearMarks();
        const panel = q('edit-action-toolbar');
        if (panel) panel.classList.remove('find-open');
        setStatus('');
    }

    function updateOffset() {
        const panel = q('edit-action-toolbar');
        if (!panel) return;
        const bulk = q('bulk-action-toolbar');
        const bulkVisible = bulk && bulk.style.display !== 'none' && bulk.offsetHeight > 0;
        panel.style.bottom = (bulkVisible ? (20 + bulk.offsetHeight + 10) : 20) + 'px';
    }

    function openFind(focusReplace) {
        ensureStyles();
        const panel = buildPanel();
        panel.style.display = 'flex';
        state.open = true;
        panel.classList.add('find-open');
        updateOffset();
        refreshMatches();

        const field = q(focusReplace ? 'nbeditReplaceInput' : 'nbeditFindInput');
        if (field) {
            field.focus();
            if (typeof field.select === 'function') field.select();
        }

        const h = hist();
        if (h && typeof h.updateUI === 'function') h.updateUI();
    }

    function show() {
        ensureStyles();
        const panel = buildPanel();
        panel.style.display = 'flex';
        updateOffset();
        const h = hist();
        if (h && typeof h.updateUI === 'function') h.updateUI();
    }

    function hide() {
        closeFind();
        const panel = q('edit-action-toolbar');
        if (panel) panel.style.display = 'none';
    }

    function toggle() {
        const panel = q('edit-action-toolbar');
        if (panel && panel.style.display !== 'none') hide();
        else show();
    }

    // ---------- bulk-toolbar offset hook --------------------------------------
    function hookBulkToolbar() {
        if (typeof window.showBulkToolbar === 'function' && !window.showBulkToolbar.__nbeditHooked) {
            const showBulk = window.showBulkToolbar;
            const hideBulk = window.hideBulkToolbar;
            window.showBulkToolbar = function () { showBulk.apply(this, arguments); updateOffset(); };
            window.hideBulkToolbar = function () { hideBulk.apply(this, arguments); updateOffset(); };
            window.showBulkToolbar.__nbeditHooked = true;
        }
    }

    // ---------- navbar button --------------------------------------------------
    function installButton(attempt) {
        const tries = attempt || 0;
        const navbar = document.getElementById('navbar');
        if (!navbar) {
            if (tries < 60) setTimeout(function () { installButton(tries + 1); }, 200);
            return;
        }
        if (q('editMenuButton')) return;

        ensureStyles();
        buildPanel();                 // hidden until requested

        const btn = document.createElement('button');
        btn.id = 'editMenuButton';
        btn.innerHTML = EDIT_ICON;
        btn.title = 'Edit: undo / redo / history / find & replace (Ctrl+F, Ctrl+H)';
        btn.onclick = toggle;

        navbar.insertBefore(btn, navbar.firstChild);

        const h = hist();
        if (h && typeof h.updateUI === 'function') h.updateUI();
        updateOffset();
    }

    // ---------- keyboard -------------------------------------------------------
    document.addEventListener('keydown', function (e) {
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
        if (e.shiftKey) return;
        const key = String(e.key || '').toLowerCase();
        if (key === 'f') {
            e.preventDefault();
            openFind(false);
        } else if (key === 'h') {
            e.preventDefault();
            openFind(true);
        }
    });

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && state.open) closeFind();
    });

    window.addEventListener('resize', updateOffset);
    window.addEventListener('load', function () {
        hookBulkToolbar();
        setTimeout(function () { installButton(0); updateOffset(); }, 300);
    });

    // ---------- boot / public API ---------------------------------------------
    function boot() {
        hookBulkToolbar();
        installButton(0);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        setTimeout(boot, 0);
    }

    window.NBEditBar = {
        show: show,
        hide: hide,
        toggle: toggle,
        openFind: openFind,
        openReplace: function () { openFind(true); },
        closeFind: closeFind,
        refresh: refreshMatches,
        replaceCurrent: replaceCurrent,
        replaceAll: replaceAll,
        state: state
    };
})();
