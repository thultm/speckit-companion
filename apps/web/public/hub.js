// The hub page: project list, one board per project in a frame, and the XNOR change records of the project picked.
const token = new URLSearchParams(location.search).get('token') ?? '';
history.replaceState(null, '', location.pathname);
const systemLight = window.matchMedia('(prefers-color-scheme: light)');
const applyTheme = () => {
    const theme = systemLight.matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    document.body.classList.toggle('vscode-light', theme === 'light');
    document.body.classList.toggle('vscode-dark', theme === 'dark');
};
applyTheme();
systemLight.addEventListener('change', applyTheme);
const $ = (id) => document.getElementById(id);
const LOG_LIMIT = 256 * 1024;

const state = { ws: null, current: null, tab: 'board', boards: new Map(), change: null, doc: null, logFor: null };

async function api(path, body) {
    const res = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-speckit-token': token, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
}

let toastTimer;
function toast(message) {
    const box = $('toast');
    box.textContent = message;
    box.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove('is-visible'), 4000);
}

function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'dataset') Object.assign(node.dataset, v);
        else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
    return node;
}

const project = () => state.ws?.projects.find((p) => p.id === state.current) ?? null;
const KIND = { harness: 'harness', repo: 'repo', speckit: 'spec kit', worktree: 'worktree' };

function renderList() {
    const ws = state.ws;
    $('hub-title').textContent = ws.harness?.project ?? 'Projects';
    $('hub-root').textContent = `${ws.root} · runs with ${ws.agent}`;
    $('hub-harness-note').hidden = !ws.harness?.error;
    $('hub-harness-note').textContent = ws.harness?.error ?? '';
    const items = ws.projects.map((p) => el('li', {}, el('button', {
        class: `hub-item${p.kind === 'worktree' ? ' is-worktree' : ''}`,
        type: 'button',
        'aria-current': p.id === state.current ? 'true' : 'false',
        dataset: { open: String(p.open), running: String(Boolean(p.running)) },
        title: p.path,
        onclick: () => select(p.id),
    }, el('span', { class: 'hub-dot', 'aria-hidden': 'true' }),
    el('span', { class: 'hub-item-name' }, p.name),
    el('span', { class: 'hub-item-meta' }, [KIND[p.kind], p.branch, p.running ? `running ${p.running}` : null, p.speckit ? null : 'no .specify'].filter(Boolean).join(' · ')))));
    $('hub-list').replaceChildren(...items);
    if (!items.length) $('hub-list').append(el('li', { class: 'hub-note' }, 'No harness, no .specify/ folder and no worktrees under this folder.'));
}

function renderProject() {
    const p = project();
    $('hub-empty').hidden = Boolean(p);
    $('hub-project').hidden = !p;
    if (!p) return;
    $('hub-project-name').textContent = p.name;
    $('hub-project-meta').textContent = [KIND[p.kind], p.branch, p.path].filter(Boolean).join(' · ');
    $('hub-worktree').hidden = p.kind !== 'speckit';
    $('tab-changes').hidden = !p.changes;
    if (!p.changes && state.tab === 'changes') state.tab = 'board';
    $('tab-board').setAttribute('aria-selected', String(state.tab === 'board'));
    $('tab-changes').setAttribute('aria-selected', String(state.tab === 'changes'));
    $('hub-board').hidden = state.tab !== 'board';
    $('hub-changes').hidden = state.tab !== 'changes';
    $('hub-request').hidden = !(state.ws.harness && p.kind === 'harness');
    renderLogControls();
}

async function select(id) {
    state.current = id;
    state.change = null;
    state.doc = null;
    renderList();
    renderProject();
    if (state.tab === 'board') await showBoard();
    else await showChanges();
}

async function showBoard() {
    const p = project();
    if (!p) return;
    const frame = $('hub-board');
    try {
        let url = state.boards.get(p.id);
        if (!url) {
            frame.removeAttribute('src');
            url = (await api('/api/open', { id: p.id })).url;
            state.boards.set(p.id, url);
        }
        if (state.current === p.id && frame.getAttribute('src') !== url) frame.src = url;
    } catch (error) {
        toast(`Could not open the board: ${error.message}`);
    }
}

async function showChanges() {
    const p = project();
    if (!p?.changes) return;
    await loadLog(p.id);
    try {
        const { changes } = await api(`/api/changes?id=${encodeURIComponent(p.id)}`);
        if (state.current !== p.id) return;
        $('hub-change-items').replaceChildren(...changes.map((c) => el('li', {}, el('button', {
            class: 'hub-item', type: 'button', 'aria-current': String(c.name === state.change),
            onclick: () => openChange(c),
        }, el('span', { class: 'hub-dot', 'aria-hidden': 'true' }), el('span', { class: 'hub-item-name' }, c.name), el('span', { class: 'hub-item-meta' }, c.docs.filter((d) => !d.startsWith('handoffs/')).join(' · ') || 'handoffs only')))));
        if (!changes.length) $('hub-change-items').append(el('li', { class: 'hub-note' }, 'No change records in intent/ yet.'));
        const again = changes.find((c) => c.name === state.change);
        if (again) await openChange(again, state.doc);
        else { $('hub-doc').replaceChildren(); $('hub-doc-tabs').replaceChildren(); $('hub-actions').replaceChildren(); }
    } catch (error) {
        toast(`Could not list changes: ${error.message}`);
    }
}

async function openChange(change, doc = null) {
    const p = project();
    state.change = change.name;
    state.doc = doc && change.docs.includes(doc) ? doc : change.docs[0];
    for (const b of $('hub-change-items').querySelectorAll('.hub-item')) b.setAttribute('aria-current', String(b.querySelector('.hub-item-name').textContent === change.name));
    $('hub-doc-tabs').replaceChildren(...change.docs.map((d) => el('button', {
        class: 'btn btn-chip', type: 'button', role: 'tab', 'aria-selected': String(d === state.doc),
        onclick: () => openChange(change, d),
    }, d)));
    $('hub-actions').replaceChildren(...state.ws.actions.map((a) => el('button', {
        class: 'btn', type: 'button', title: `/change-workflow:${a.skill} ${change.name}`,
        onclick: async () => {
            try {
                await api('/api/change/run', { id: p.id, change: change.name, action: a.id });
                toast(`${a.label}: sent to ${state.ws.agent}`);
            } catch (error) {
                toast(`Could not run ${a.label}: ${error.message}`);
            }
        },
    }, a.label)));
    try {
        const { html } = await api(`/api/change?id=${encodeURIComponent(p.id)}&change=${encodeURIComponent(change.name)}&doc=${encodeURIComponent(state.doc)}`);
        if (state.change !== change.name) return;
        const body = el('div', { id: 'markdown-content' });
        body.innerHTML = html;
        $('hub-doc').replaceChildren(el('div', { class: 'viewer-scope' }, el('main', { class: 'content-area' }, body)));
    } catch (error) {
        toast(`Could not read ${state.doc}: ${error.message}`);
    }
}

async function loadLog(id) {
    if (state.logFor === id) return;
    state.logFor = id;
    const { log } = await api(`/api/log?id=${encodeURIComponent(id)}`);
    if (state.logFor !== id) return;
    $('hub-log').textContent = log;
    $('hub-log').scrollTop = $('hub-log').scrollHeight;
}

function renderLogControls() {
    const p = project();
    if (!p) return;
    $('hub-log-status').textContent = p.running ? `${state.ws.agent} is running ${p.running}` : `${state.ws.agent} is idle`;
    $('hub-log-stop').hidden = !p.running;
    $('hub-reply').hidden = !p.canReply;
}

function patchProject(id, patch) {
    const p = state.ws?.projects.find((q) => q.id === id);
    if (!p) return;
    Object.assign(p, patch);
    renderList();
    if (id === state.current) renderLogControls();
}

$('tab-board').addEventListener('click', () => { state.tab = 'board'; renderProject(); void showBoard(); });
$('tab-changes').addEventListener('click', () => { state.tab = 'changes'; renderProject(); void showChanges(); });
$('hub-rescan').addEventListener('click', async () => {
    try {
        state.ws = await api('/api/rescan', {});
        renderList();
        renderProject();
    } catch (error) {
        toast(`Rescan failed: ${error.message}`);
    }
});
$('hub-worktree').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('hub-worktree-name');
    try {
        const { project: made } = await api('/api/worktree', { id: state.current, name: input.value.trim() });
        input.value = '';
        toast(`Worktree ready${made ? `: ${made.path}` : ''}`);
        if (made) await select(made.id);
    } catch (error) {
        toast(error.message);
    }
});
$('hub-request').addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = $('hub-request-text');
    try {
        await api('/api/request', { id: state.current, text: text.value });
        text.value = '';
        toast(`Sent to ${state.ws.agent}: it picks the lane and captures the intent`);
    } catch (error) {
        toast(error.message);
    }
});
$('hub-log-stop').addEventListener('click', async () => {
    try {
        await api('/api/stop', { id: state.current });
    } catch (error) {
        toast(error.message);
    }
});
$('hub-reply').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('hub-reply-text');
    if (!input.value.trim()) return;
    try {
        const { sent } = await api('/api/reply', { id: state.current, text: input.value });
        if (sent) input.value = '';
        else toast('No earlier run to continue yet.');
    } catch (error) {
        toast(error.message);
    }
});

const events = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
events.addEventListener('workspace', (event) => {
    state.ws = JSON.parse(event.data);
    if (state.current && !project()) state.current = null;
    renderList();
    renderProject();
});
events.addEventListener('status', (event) => {
    const { id, running, open, canReply } = JSON.parse(event.data);
    patchProject(id, { running, ...(open ? { open } : {}), ...(typeof canReply === 'boolean' ? { canReply } : {}) });
    if (running === null && id === state.current && state.tab === 'changes') void showChanges();
});
events.addEventListener('output', (event) => {
    const { id, chunk } = JSON.parse(event.data);
    if (id !== state.logFor) return;
    const log = $('hub-log');
    const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 4;
    log.textContent = (log.textContent + chunk).slice(-LOG_LIMIT);
    if (atEnd) log.scrollTop = log.scrollHeight;
});
