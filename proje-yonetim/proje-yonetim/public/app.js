import {
  parseCommand, compileQuery, QueryError, parseEstimate, formatEstimate, formatDateTR,
  PRIORITIES, PRIORITY_LABEL, FIELD_NAMES, norm,
} from '/shared/parser.js';
import { createPhase2 } from '/phase2.js';

// ====================================================================== yardımcılar
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') value = v;
    else if (['checked', 'disabled', 'selected', 'hidden', 'draggable', 'readOnly'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) el.value = value;
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);

// replaceChildren: null/false değerleri atla, iç içe dizileri düzleştir
const _replaceChildren = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function (...kids) {
  return _replaceChildren.apply(this, kids.flat(Infinity).filter((k) => k != null && k !== false));
};

const state = { me: null, projects: [], proj: null, tasks: [], filterTag: null, notif: { unread: 0, items: [] }, view: null, modal: null, stream: null, streamKey: null };

async function api(method, url, body) {
  const res = await fetch(url, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && state.me && url !== '/api/me') {
    state.me = null;
    location.hash = '#/login';
    renderRoute();
  }
  if (!res.ok) {
    const e = new Error(data.error || 'Beklenmeyen hata');
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}
function toast(msg, type = 'ok') {
  const t = h('div', { class: 'toast ' + (type === 'error' ? 'error' : '') }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 4200);
}
const initials = (name) => (name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((s) => s[0].toLocaleUpperCase('tr')).join('');
const avatar = (u, cls = '') => (u ? h('span', { class: 'avatar ' + cls, title: u.name + ' (@' + u.handle + ')' }, initials(u.name)) : h('span', { class: 'avatar ' + cls, title: 'Atanmamış', style: { opacity: '.45' } }, '–'));
const PRIO_ICON = { dusuk: '▽', orta: '◇', yuksek: '△', acil: '▲' };
const prioBadge = (p) => (p ? h('span', { class: 'prio p-' + p }, `${PRIO_ICON[p]} ${PRIORITY_LABEL[p]}`) : null);
const tagChip = (g, { on = false, onclick, onremove } = {}) =>
  h('span', { class: 'tag' + (on ? ' on' : ''), style: { '--c': g.color }, onclick }, h('i'), g.name, onremove ? h('span', { class: 'x', title: 'Kaldır', onclick: (e) => { e.stopPropagation(); onremove(); } }, '×') : null);
function timeAgo(ms) {
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 45) return 'az önce';
  if (s < 3600) return `${Math.round(s / 60)} dk önce`;
  if (s < 86400) return `${Math.round(s / 3600)} sa önce`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)} gün önce`;
  return new Date(ms).toLocaleDateString('tr-TR');
}
const ROLE_LABEL = { yonetici: 'Yönetici', proje_yoneticisi: 'Proje Yöneticisi', takim_uyesi: 'Takım Üyesi', izleyici: 'İzleyici' };
const projPath = (tab = 'board', q = '') => `#/p/${state.proj.project.id}/${tab}${q}`;
const can = () => state.proj?.can || {};
const quoteVal = (s) => (/^[\p{L}\p{N}_.\-]+$/u.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);

// ====================================================================== otomatik tamamlama (@ ve #)
function attachAutocomplete(input, getSources) {
  const box = h('div', { class: 'ac-box', hidden: true });
  input.parentElement.append(box);
  let items = [];
  let idx = 0;
  let tokenStart = 0;
  let trig = '';
  const close = () => { box.hidden = true; items = []; };
  const draw = () => {
    box.replaceChildren(...items.map((it, i) =>
      h('div', { class: 'ac-item' + (i === idx ? ' sel' : ''), onmousedown: (e) => { e.preventDefault(); choose(it); } },
        it.color ? h('span', { class: 'tag', style: { '--c': it.color } }, h('i'), it.label) : h('b', {}, it.label),
        it.sub ? h('span', { class: 'muted' }, it.sub) : null)));
  };
  const update = () => {
    const pos = input.selectionStart ?? input.value.length;
    const m = input.value.slice(0, pos).match(/(^|\s)([@#])([\p{L}\p{N}_-]*)$/u);
    if (!m) return close();
    trig = m[2];
    const q = norm(m[3]);
    tokenStart = pos - m[3].length - 1;
    const src = getSources() || {};
    if (trig === '@') items = (src.members || []).filter((u) => norm(u.handle).includes(q) || norm(u.name).includes(q)).slice(0, 6).map((u) => ({ value: u.handle, label: '@' + u.handle, sub: u.name }));
    else items = (src.tags || []).filter((g) => norm(g.name).includes(q)).slice(0, 6).map((g) => ({ value: g.name, label: g.name, color: g.color }));
    if (!items.length) return close();
    idx = 0;
    draw();
    box.hidden = false;
  };
  const choose = (it) => {
    const pos = input.selectionStart ?? input.value.length;
    const ins = trig + it.value + ' ';
    input.value = input.value.slice(0, tokenStart) + ins + input.value.slice(pos);
    const np = tokenStart + ins.length;
    input.setSelectionRange(np, np);
    close();
    input.dispatchEvent(new Event('input'));
    input.focus();
  };
  input.addEventListener('input', update);
  input.addEventListener('click', update);
  input.addEventListener('keydown', (e) => {
    if (box.hidden || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); idx = (idx + 1) % items.length; draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); idx = (idx - 1 + items.length) % items.length; draw(); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopImmediatePropagation(); choose(items[idx]); }
    else if (e.key === 'Escape') { e.stopImmediatePropagation(); close(); }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
}

// ====================================================================== Faz 2 modülü
const P2 = createPhase2({
  h, $, api, state, toast, avatar, prioBadge, tagChip, timeAgo, formatDateTR, formatEstimate, PRIORITIES, PRIORITY_LABEL, PRIO_ICON,
  attachAutocomplete, norm, can, parseEstimate,
  openTask: (id) => openTask(id), loadNotifications: () => loadNotifications(),
});

// ====================================================================== canlı akış, bildirimler
function connectStream(pid) {
  const key = String(pid || 0);
  if (state.streamKey === key && state.stream) return;
  state.stream?.close();
  state.streamKey = key;
  const es = new EventSource('/api/stream?project=' + key);
  let timer = null;
  es.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'notify') { loadNotifications(); state.view?.onNotify?.(); }
    else {
      clearTimeout(timer);
      timer = setTimeout(() => { state.view?.refresh?.(); state.modal?.refresh?.(); }, 150);
    }
  };
  state.stream = es;
}
async function loadNotifications() {
  if (!state.me) return;
  try {
    state.notif = await api('GET', '/api/notifications');
    const b = $('#notif-badge');
    if (b) { b.textContent = state.notif.unread > 99 ? '99+' : state.notif.unread; b.hidden = !state.notif.unread; }
    if ($('#notif-pop')) drawNotifPop();
  } catch { /* sessiz */ }
}
function drawNotifPop() {
  const pop = $('#notif-pop');
  pop.replaceChildren(
    h('h4', {}, 'Bildirimler', h('button', { class: 'btn sm', onclick: async () => { await api('POST', '/api/notifications/read-all', {}); loadNotifications(); } }, 'Tümünü okundu işaretle')),
    state.notif.items.length
      ? state.notif.items.map((n) =>
          h('div', { class: 'notif ' + (n.read ? 'read' : 'unread'), onclick: async () => {
            await api('POST', `/api/notifications/${n.id}/read`, {});
            pop.remove();
            loadNotifications();
            if (n.projectId && n.taskId) {
              const target = `#/p/${n.projectId}/board?task=${n.taskId}`;
              if (location.hash === target) openTask(n.taskId);
              else location.hash = target;
            }
          } }, h('span', { class: 'dot' }), h('div', {}, h('div', {}, n.message), h('div', { class: 'muted', style: { fontSize: '12px' } }, timeAgo(n.at)))))
      : h('div', { class: 'empty' }, 'Henüz bildirim yok'));
}

const logo = () => {
  const el = h('span', { class: 'logo' });
  el.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="#fff"><path d="M1 1h3v12H1zM5.5 1h3v8h-3zM10 1h3v5h-3z"/></svg>';
  return el;
};

// ====================================================================== kabuk (üst çubuk)
function renderShell() {
  const app = $('#app');
  if ($('#main')) return updateTopbar();
  app.replaceChildren(
    h('header', { class: 'topbar', id: 'topbar' }),
    h('main', { id: 'main' }));
  updateTopbar();
}
function updateTopbar() {
  const bar = $('#topbar');
  const bell = h('div', { class: 'bell', style: { position: 'relative' } },
    h('button', { class: 'btn', title: 'Bildirimler', 'aria-label': 'Bildirimler', onclick: async (e) => {
      e.stopPropagation();
      if ($('#notif-pop')) return $('#notif-pop').remove();
      const pop = h('div', { class: 'pop', id: 'notif-pop', onclick: (ev) => ev.stopPropagation() });
      bell.append(pop);
      await loadNotifications();
      drawNotifPop();
    } }, '🔔', h('span', { class: 'badge', id: 'notif-badge', hidden: !state.notif.unread }, state.notif.unread)));
  bar.replaceChildren(
    h('a', { class: 'brand', href: '#/home' }, logo(), 'Proje Yönetimi'),
    h('nav', { class: 'topnav' }, h('a', { href: '#/home', class: location.hash.startsWith('#/home') ? 'on' : '' }, 'Ana sayfa'), h('a', { href: '#/projects', class: /^#\/(projects|p\/)/.test(location.hash) ? 'on' : '' }, 'Projeler')),
    state.proj ? h('span', { class: 'crumb' }, '/ ', h('b', {}, state.proj.project.name), ' ', h('span', { class: 'code-pill' }, state.proj.project.code)) : null,
    h('span', { class: 'spacer' }),
    h('span', { id: 'timer-slot' }, P2.timerChip()),
    h('button', { class: 'btn', onclick: () => openPalette(), title: 'Hızlı görev oluştur' }, '⚡ Hızlı görev ', h('kbd', {}, 'Ctrl K')),
    bell,
    h('div', { class: 'row' }, avatar(state.me, 'lg'), h('div', { style: { lineHeight: 1.2 } }, h('div', { style: { fontWeight: 600 } }, state.me.name), h('div', { class: 'muted', style: { fontSize: '11.5px' } }, state.me.isAdmin ? 'Yönetici' : '@' + state.me.handle))),
    h('button', { class: 'btn', onclick: async () => { await api('POST', '/api/logout', {}); state.me = null; state.proj = null; state.stream?.close(); state.stream = state.streamKey = null; location.hash = '#/login'; renderRoute(); } }, 'Çıkış'));
}
document.addEventListener('click', () => $('#notif-pop')?.remove());

// ====================================================================== giriş / kayıt (FR-01)
function renderAuth() {
  let mode = 'login';
  const app = $('#app');
  const draw = () => {
    const err = h('div', { class: 'err', role: 'alert' });
    const name = h('input', { type: 'text', autocomplete: 'name', required: true });
    const email = h('input', { type: 'email', autocomplete: 'email', required: true });
    const pw = h('input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', required: true });
    const form = h('form', { class: 'form-grid', onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        state.me = await api('POST', mode === 'login' ? '/api/login' : '/api/register', { name: name.value, email: email.value, password: pw.value });
        location.hash = '#/home';
        renderRoute();
      } catch (ex) { err.textContent = ex.message; }
    } },
      mode === 'register' ? h('div', {}, h('label', { class: 'field' }, 'Ad Soyad'), name) : null,
      h('div', {}, h('label', { class: 'field' }, 'E-posta'), email),
      h('div', {}, h('label', { class: 'field' }, 'Şifre'), pw, mode === 'register' ? h('div', { class: 'hint' }, 'En az 8 karakter') : null),
      err,
      h('button', { class: 'btn primary', type: 'submit', style: { justifyContent: 'center' } }, mode === 'login' ? 'Giriş yap' : 'Kayıt ol'),
      mode === 'register' ? h('div', { class: 'hint' }, 'Sisteme ilk kayıt olan kullanıcı otomatik olarak Yönetici olur.') : null);
    app.replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'panel' },
      h('h1', {}, 'Proje Yönetimi'), h('div', { class: 'muted' }, 'Görevlerini planla, takip et, ekibinle birlikte çalış.'),
      h('div', { class: 'tabs-mini' },
        h('button', { class: mode === 'login' ? 'on' : '', onclick: () => { mode = 'login'; draw(); } }, 'Giriş'),
        h('button', { class: mode === 'register' ? 'on' : '', onclick: () => { mode = 'register'; draw(); } }, 'Kayıt ol')),
      form)));
    (mode === 'login' ? email : name).focus();
  };
  draw();
}

// ====================================================================== proje listesi (FR-02)
async function renderProjects() {
  state.proj = null;
  state.view = null;
  updateTopbar();
  connectStream(0);
  const main = $('#main');
  main.replaceChildren(h('div', { class: 'loading' }, 'Yükleniyor…'));
  state.projects = await api('GET', '/api/projects');
  const create = state.me.isAdmin ? h('div', { class: 'panel', style: { marginBottom: '18px' } }, h('h3', {}, 'Yeni proje'), (() => {
    const name = h('input', { type: 'text', placeholder: 'Proje adı (örn. Web Sitesi)' });
    const code = h('input', { type: 'text', placeholder: 'Kısa kod (örn. WEB)', maxlength: 10, style: { textTransform: 'uppercase' } });
    const desc = h('input', { type: 'text', placeholder: 'Açıklama (isteğe bağlı)' });
    const err = h('div', { class: 'err' });
    return h('form', { onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        const p = await api('POST', '/api/projects', { name: name.value, code: code.value, description: desc.value });
        location.hash = `#/p/${p.id}/board`;
      } catch (ex) { err.textContent = ex.message; }
    } }, h('div', { class: 'row' }, h('div', { style: { flex: 2 } }, name), h('div', { style: { flex: 1 } }, code), h('div', { style: { flex: 3 } }, desc), h('button', { class: 'btn primary', type: 'submit' }, 'Oluştur')), err);
  })()) : null;

  main.replaceChildren(
    h('div', { class: 'page-title' }, h('h1', {}, 'Projeler')),
    create,
    state.projects.length
      ? h('div', { class: 'grid-cards' }, state.projects.map((p) => h('div', { class: 'panel project-card', onclick: () => (location.hash = `#/p/${p.id}/board`) },
          h('h3', {}, p.name, h('span', { class: 'code-pill' }, p.code)),
          h('div', { class: 'muted', style: { minHeight: '20px', marginBottom: '12px' } }, p.description || ' '),
          h('div', { class: 'bar ok' }, h('i', { style: { width: (p.total ? Math.round((p.done / p.total) * 100) : 0) + '%' } })),
          h('div', { class: 'row', style: { marginTop: '8px', justifyContent: 'space-between' } },
            h('span', { class: 'muted' }, `${p.done}/${p.total} görev tamamlandı · ${p.members} üye`),
            h('span', { class: 'code-pill', style: { background: 'var(--surface-2)', color: 'var(--muted)' } }, ROLE_LABEL[p.role])),
          state.me.isAdmin ? h('div', { style: { marginTop: '8px' } }, h('button', { class: 'btn sm danger', onclick: async (e) => {
            e.stopPropagation();
            if (confirm(`“${p.name}” projesi ve tüm görevleri kalıcı olarak silinecek. Emin misiniz?`)) { await api('DELETE', '/api/projects/' + p.id); renderProjects(); }
          } }, 'Projeyi sil')) : null)))
      : h('div', { class: 'panel empty' }, state.me.isAdmin ? 'Henüz proje yok. Yukarıdan ilk projeni oluştur.' : 'Henüz hiçbir projeye üye değilsiniz. Bir yöneticiden sizi projeye eklemesini isteyin.'));
}

// ====================================================================== proje sayfası
async function renderProjectPage(pid, tab, params) {
  const main = $('#main');
  if (!state.proj || state.proj.project.id !== pid) {
    main.replaceChildren(h('div', { class: 'loading' }, 'Yükleniyor…'));
    state.filterTag = null;
  }
  try {
    state.proj = await api('GET', '/api/projects/' + pid);
  } catch (e) {
    state.proj = null;
    updateTopbar();
    return main.replaceChildren(h('div', { class: 'panel empty' }, e.message, h('div', { style: { marginTop: '10px' } }, h('a', { href: '#/projects' }, '← Projelere dön'))));
  }
  updateTopbar();
  connectStream(pid);
  const tabs = [['board', 'Pano'], ['search', 'Arama'], ['templates', 'Şablonlar'], ...(can().viewDashboard ? [['dashboard', 'Yönetici Panosu']] : []), ['activity', 'Aktivite'], ['members', 'Üyeler']];
  const content = h('div', { id: 'tabcontent' });
  main.replaceChildren(
    h('div', { class: 'page-title' }, h('h1', {}, state.proj.project.name), h('span', { class: 'code-pill' }, state.proj.project.code), h('span', { class: 'muted' }, state.proj.project.description), h('span', { class: 'spacer' }),
      h('span', { class: 'code-pill', style: { background: 'var(--surface-2)', color: 'var(--muted)' }, title: 'Bu projedeki rolünüz' }, state.proj.roleLabel)),
    h('nav', { class: 'tabs' }, tabs.map(([k, label]) => h('a', { href: projPath(k), class: tab === k ? 'on' : '' }, label))),
    content);
  state.view = null;
  const renderers = { board: renderBoard, search: renderSearch, templates: P2.renderTemplates, dashboard: renderDashboard, activity: renderActivity, members: renderMembers };
  if (tab === 'dashboard' && !can().viewDashboard) return content.replaceChildren(h('div', { class: 'panel empty' }, 'Yönetici panosunu görme yetkiniz yok.'));
  await (renderers[tab] || renderBoard)(content, params);
  if (params.get('task')) openTask(+params.get('task'));
}

// ---------------------------------------------------------------------- Kanban (FR-10, FR-05)
async function renderBoard(el) {
  const draw = () => {
    const meta = state.proj;
    const visible = state.tasks.filter((t) => !state.filterTag || t.tags.some((g) => g.id === state.filterTag));
    const filterBar = h('div', { class: 'filterbar' },
      h('span', { class: 'muted', style: { fontWeight: 600 } }, 'Etiketler:'),
      meta.tags.length ? meta.tags.map((g) => tagChip(g, { on: state.filterTag === g.id, onclick: () => { state.filterTag = state.filterTag === g.id ? null : g.id; draw(); } })) : h('span', { class: 'muted' }, 'henüz etiket yok'),
      state.filterTag ? h('button', { class: 'btn sm', onclick: () => { state.filterTag = null; draw(); } }, '✕ Filtreyi kaldır') : null,
      h('span', { class: 'spacer' }),
      can().editColumns ? h('button', { class: 'btn', onclick: () => P2.openColumnsEditor() }, '⚙ Sütunlar') : null,
      can().writeTask ? h('button', { class: 'btn primary', onclick: () => openPalette() }, '+ Görev ekle') : null);

    const cols = meta.columns.map((col) => {
      const list = visible.filter((t) => t.column.id === col.id);
      const body = h('div', { class: 'col-body' }, list.map(taskCard));
      const colEl = h('div', { class: 'col', 'data-col': col.id },
        h('div', { class: 'col-head' }, col.name, h('span', { class: 'count' }, list.length)), body);
      if (can().writeTask) wireDrop(colEl, body, col);
      return colEl;
    });
    const empty = !state.tasks.length ? h('div', { class: 'panel', style: { marginBottom: '14px', background: 'var(--accent-soft)' } },
      h('b', {}, 'İlk görevini 5 dakikadan kısa sürede oluştur: '),
      h('span', {}, `${can().writeTask ? 'Ctrl+K ile açılan satıra şunu yaz: ' : ''}`), can().writeTask ? h('code', { class: 'mono' }, 'Login hatası #bug !yuksek ^yarin') : h('span', { class: 'muted' }, 'Bu projede henüz görev yok.')) : null;
    el.replaceChildren(filterBar, empty, h('div', { class: 'board' }, cols));
  };
  const load = async () => { state.tasks = await api('GET', `/api/projects/${state.proj.project.id}/tasks`); draw(); };
  state.view = { refresh: async () => { state.proj = await api('GET', '/api/projects/' + state.proj.project.id); state.tasks = await api('GET', `/api/projects/${state.proj.project.id}/tasks`); draw(); } };
  await load();
}

function taskCard(t) {
  const draggable = !!can().writeTask;
  return h('div', {
    class: 'card' + (t.overdue ? ' overdue' : ''), draggable, 'data-id': t.id,
    onclick: () => openTask(t.id),
    ondragstart: (e) => { e.dataTransfer.setData('text/plain', String(t.id)); e.dataTransfer.effectAllowed = 'move'; e.currentTarget.classList.add('dragging'); },
    ondragend: (e) => { e.currentTarget.classList.remove('dragging'); document.querySelectorAll('.drop-line').forEach((x) => x.remove()); document.querySelectorAll('.col.over').forEach((x) => x.classList.remove('over')); },
  },
    h('div', { class: 'card-top' }, h('span', { class: 'key' }, t.key), prioBadge(t.priority)),
    h('div', { class: 'card-title' }, t.title),
    t.tags.length ? h('div', { class: 'card-tags' }, t.tags.map((g) => tagChip(g, { onclick: (e) => { e.stopPropagation(); state.filterTag = g.id; state.view.refresh(); } }))) : null,
    h('div', { class: 'card-foot' },
      t.dueDate ? h('span', { class: 'due' + (t.overdue ? ' over' : '') }, '📅 ' + formatDateTR(t.dueDate).slice(0, 5)) : null,
      t.overdue ? h('span', { class: 'pill-over' }, 'Gecikmiş') : null,
      P2.cardBadges(t),
      h('span', { class: 'grow' }), avatar(t.assignee)));
}

function wireDrop(colEl, body, col) {
  const target = (e) => {
    const cards = [...body.querySelectorAll('.card:not(.dragging)')];
    return cards.find((c) => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; }) || null;
  };
  colEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    colEl.classList.add('over');
    document.querySelectorAll('.drop-line').forEach((x) => x.remove());
    const before = target(e);
    const line = h('div', { class: 'drop-line' });
    before ? body.insertBefore(line, before) : body.append(line);
  });
  colEl.addEventListener('dragleave', (e) => { if (!colEl.contains(e.relatedTarget)) { colEl.classList.remove('over'); body.querySelectorAll('.drop-line').forEach((x) => x.remove()); } });
  colEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    const id = +e.dataTransfer.getData('text/plain');
    const before = target(e);
    colEl.classList.remove('over');
    body.querySelectorAll('.drop-line').forEach((x) => x.remove());
    if (!id) return;
    try {
      await api('POST', `/api/tasks/${id}/move`, { columnId: col.id, beforeTaskId: before ? +before.dataset.id : null });
      await state.view.refresh();
    } catch (ex) { toast(ex.message, 'error'); state.view.refresh(); }
  });
}

// ---------------------------------------------------------------------- görev penceresi (FR-04, 12, 14)
async function openTask(id) {
  closeModal();
  let detail;
  try { detail = await api('GET', '/api/tasks/' + id); } catch (e) { return toast(e.message, 'error'); }
  const overlay = h('div', { class: 'overlay', id: 'task-modal', onmousedown: (e) => { if (e.target === overlay) closeModal(); } });
  document.body.append(overlay);
  overlay.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length || !state.proj?.can.writeTask) return;
    e.preventDefault();
    P2.uploadMany(id, files, () => state.modal?.refresh?.());
  });
  const draw = () => {
    const { task: t, comments, activity, canDelete } = detail;
    const meta = state.proj;
    const w = !!meta?.can.writeTask;
    const patch = async (body) => {
      try { await api('PATCH', '/api/tasks/' + t.id, body); await refresh(); state.view?.refresh?.(); } catch (e) { toast(e.message, 'error'); await refresh(); }
    };
    const title = h('input', { class: 'title-input', type: 'text', value: t.title, disabled: !w, onchange: (e) => patch({ title: e.target.value }) });
    const status = h('select', { disabled: !w, onchange: async (e) => { try { await api('POST', `/api/tasks/${t.id}/move`, { columnId: +e.target.value }); await refresh(); state.view?.refresh?.(); } catch (ex) { toast(ex.message, 'error'); } } },
      meta.columns.map((c) => h('option', { value: c.id, selected: c.id === t.column.id }, c.name)));
    const assignee = h('select', { disabled: !w, onchange: (e) => patch({ assignee: e.target.value || null }) },
      h('option', { value: '' }, '— Atanmamış —'), meta.members.map((m) => h('option', { value: m.handle, selected: t.assignee?.handle === m.handle }, `${m.name} (@${m.handle})`)));
    const prio = h('select', { disabled: !w, onchange: (e) => patch({ priority: e.target.value || null }) },
      h('option', { value: '' }, '— Belirsiz —'), PRIORITIES.map((p) => h('option', { value: p, selected: t.priority === p }, `${PRIO_ICON[p]} ${PRIORITY_LABEL[p]}`)));
    const due = h('input', { type: 'date', value: t.dueDate || '', disabled: !w, onchange: (e) => patch({ dueDate: e.target.value || null }) });
    const est = h('input', { type: 'text', value: t.estimateMin != null ? formatEstimate(t.estimateMin).replace(' sa', 's').replace(' dk', 'd').replace(',', '.') : '', placeholder: 'örn. 4s veya 30d', disabled: !w, onchange: (e) => {
      const v = e.target.value.trim();
      if (!v) return patch({ estimateMin: null });
      const m = parseEstimate(v);
      if (m == null) { toast('Süre biçimi: 4s (saat) veya 30d (dakika)', 'error'); return refresh(); }
      patch({ estimateMin: m });
    } });
    const tagInputWrap = h('div', { class: 'ac-wrap' });
    const tagInput = h('input', { type: 'text', placeholder: 'etiket ekle…', list: 'taglist', disabled: !w, onkeydown: (e) => {
      if (e.key === 'Enter' && tagInput.value.trim()) { e.preventDefault(); patch({ tags: [...t.tags.map((g) => g.name), tagInput.value.trim().replace(/^#/, '')] }); }
    } });
    tagInputWrap.append(tagInput);
    const desc = h('textarea', { rows: 5, disabled: !w, placeholder: 'Açıklama ekle…', onchange: (e) => patch({ description: e.target.value }) }, t.description);

    // yorum yazma
    const cInputWrap = h('div', { class: 'ac-wrap' });
    const cInput = h('textarea', { rows: 3, placeholder: 'Yorum yaz… (@ ile birini etiketle, Ctrl+Enter ile gönder)', disabled: !w });
    cInputWrap.append(cInput);
    attachAutocomplete(cInput, () => ({ members: meta.members }));
    const send = async () => {
      if (!cInput.value.trim()) return;
      try { detail = { ...detail, ...(await api('POST', `/api/tasks/${t.id}/comments`, { body: cInput.value })) }; draw(); state.view?.refresh?.(); } catch (e) { toast(e.message, 'error'); }
    };
    cInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } });

    overlay.replaceChildren(h('div', { class: 'modal', role: 'dialog', 'aria-label': t.key },
      h('div', { class: 'modal-head' }, h('span', { class: 'key' }, t.key), t.overdue ? h('span', { class: 'pill-over' }, 'Gecikmiş') : null, h('span', { class: 'spacer' }),
        canDelete ? h('button', { class: 'btn sm danger', onclick: async () => { if (confirm(`${t.key} silinsin mi?`)) { await api('DELETE', '/api/tasks/' + t.id); closeModal(); state.view?.refresh?.(); toast('Görev silindi'); } } }, 'Sil') : null,
        h('button', { class: 'btn sm', onclick: closeModal, 'aria-label': 'Kapat' }, '✕')),
      h('div', { style: { padding: '0 20px' } }, title),
      h('div', { class: 'modal-body' },
        h('div', {},
          h('div', { class: 'section-title', style: { marginTop: 0 } }, 'Açıklama'), desc,
          P2.attachmentsSection({ detail, w, refresh }),
          h('div', { class: 'section-title' }, `Yorumlar (${comments.length})`),
          comments.map((c) => commentView(c, async (body) => { detail = { ...detail, ...(await api('PATCH', '/api/comments/' + c.id, { body })) }; draw(); }, async () => { if (confirm('Yorum silinsin mi?')) { detail = { ...detail, ...(await api('DELETE', '/api/comments/' + c.id)) }; draw(); } })),
          w ? [cInputWrap, h('div', { style: { marginTop: '8px' } }, h('button', { class: 'btn primary', onclick: send }, 'Yorum yaz'))] : h('div', { class: 'hint' }, 'İzleyici rolüyle yorum yazamazsınız.'),
          h('div', { class: 'section-title' }, 'Aktivite'),
          h('ul', { class: 'activity' }, activity.map((a) => h('li', {}, h('b', {}, a.user?.name || 'Sistem'), ' · ', a.text, h('span', { class: 'muted' }, ' · ' + timeAgo(a.at)))))),
        h('div', { class: 'side' },
          h('div', {}, h('label', { class: 'field' }, 'Durum'), status),
          h('div', {}, h('label', { class: 'field' }, 'Atanan'), assignee),
          h('div', {}, h('label', { class: 'field' }, 'Öncelik'), prio),
          h('div', {}, h('label', { class: 'field' }, 'Son tarih'), due),
          h('div', {}, h('label', { class: 'field' }, 'Tahmini süre'), est),
          P2.timeSection({ detail, w, refresh: async () => { await refresh(); state.view?.refresh?.(); } }),
          h('div', {}, h('label', { class: 'field' }, 'Etiketler'),
            h('div', { class: 'card-tags' }, t.tags.map((g) => tagChip(g, { onremove: w ? () => patch({ tags: t.tags.filter((x) => x.id !== g.id).map((x) => x.name) }) : null }))),
            tagInputWrap, h('datalist', { id: 'taglist' }, meta.tags.map((g) => h('option', { value: g.name })))),
          w ? h('button', { class: 'btn sm', onclick: () => P2.saveAsTemplate(t) }, '📄 Şablon olarak kaydet') : null,
          h('div', { class: 'hint' }, `Oluşturan: ${t.creator.name}`, h('br'), `Oluşturulma: ${new Date(t.createdAt).toLocaleString('tr-TR')}`)))));
  };
  const refresh = async () => {
    try { detail = await api('GET', '/api/tasks/' + id); draw(); } catch { closeModal(); }
  };
  state.modal = { id, refresh: async () => { const keep = document.activeElement; if (keep && overlay.contains(keep) && /INPUT|TEXTAREA|SELECT/.test(keep.tagName)) return; await refresh(); } };
  if (!state.proj || state.proj.project.id !== detail.task.projectId) state.proj = await api('GET', '/api/projects/' + detail.task.projectId);
  draw();
}
function commentView(c, onEdit, onDelete) {
  const mine = c.user.id === state.me.id;
  const bodyEl = h('div', { class: 'body' }, renderMentions(c.body));
  const wrap = h('div', { class: 'comment' }, avatar(c.user, 'lg'),
    h('div', { class: 'bubble' },
      h('div', { class: 'meta' }, h('b', { style: { color: 'var(--text)' } }, c.user.name), timeAgo(c.createdAt), c.editedAt ? h('i', {}, '(düzenlendi)') : null, h('span', { class: 'spacer' }),
        mine ? [h('button', { class: 'btn sm ghost', onclick: () => {
          const ta = h('textarea', { rows: 3 }, c.body);
          bodyEl.replaceChildren(ta, h('div', { style: { marginTop: '6px' } }, h('button', { class: 'btn sm primary', onclick: () => onEdit(ta.value) }, 'Kaydet'), ' ', h('button', { class: 'btn sm', onclick: () => bodyEl.replaceChildren(renderMentions(c.body)) }, 'Vazgeç')));
        } }, 'Düzenle'), h('button', { class: 'btn sm ghost danger', onclick: onDelete }, 'Sil')] : null),
      bodyEl));
  return wrap;
}
function renderMentions(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/@[\p{L}\p{N}_]+/gu)) {
    out.push(text.slice(last, m.index), h('span', { class: 'mention' }, m[0]));
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}
function closeModal() {
  $('#task-modal')?.remove();
  state.modal = null;
  if (location.hash.includes('task=')) history.replaceState(null, '', location.hash.replace(/[?&]task=\d+/, '').replace(/\?$/, ''));
}

// ---------------------------------------------------------------------- hızlı komut satırı (FR-06)
async function openPalette() {
  if ($('#palette-overlay')) return;
  if (!state.me) return;
  let pid = state.proj?.project.id || null;
  if (!pid) {
    if (!state.projects.length) state.projects = await api('GET', '/api/projects');
    const usable = state.projects.filter((p) => p.role !== 'izleyici');
    if (!usable.length) return toast('Görev oluşturabileceğiniz bir proje yok', 'error');
    pid = usable[0].id;
  } else if (!state.proj.can.writeTask) return toast('Bu projede görev oluşturma yetkiniz yok (İzleyici)', 'error');

  let meta = state.proj?.project.id === pid ? state.proj : await api('GET', '/api/projects/' + pid);
  let pendingConfirm = false;
  const overlay = h('div', { class: 'overlay palette-overlay', id: 'palette-overlay', onmousedown: (e) => { if (e.target === overlay) close(); } });
  const close = () => overlay.remove();
  const inputWrap = h('div', { class: 'ac-wrap' });
  const input = h('input', { type: 'text', class: 'cmd', placeholder: 'Login hatası @ayse #bug !yuksek ^12.10', autocomplete: 'off', spellcheck: 'false' });
  inputWrap.append(input);
  attachAutocomplete(input, () => ({ members: meta.members, tags: meta.tags })); // Enter'ı önce o yakalamalı
  const chips = h('div', { class: 'chips' });
  const msg = h('div', {});
  const projSel = state.proj ? null : h('select', { style: { width: 'auto', marginBottom: '10px' }, onchange: async (e) => { pid = +e.target.value; meta = await api('GET', '/api/projects/' + pid); preview(); } },
    state.projects.filter((p) => p.role !== 'izleyici').map((p) => h('option', { value: p.id }, `${p.code} · ${p.name}`)));

  const preview = () => {
    pendingConfirm = false;
    msg.replaceChildren();
    const cmd = parseCommand(input.value);
    const out = [];
    if (cmd.title) out.push(h('span', { class: 'chip' }, '📝 ', cmd.title));
    if (cmd.assignee) {
      const m = meta.members.find((u) => u.handle === cmd.assignee);
      out.push(h('span', { class: 'chip' + (m ? '' : ' bad') }, '👤 @' + cmd.assignee, h('small', {}, m ? m.name : 'projede böyle bir kullanıcı yok')));
    }
    for (const n of cmd.tags) {
      const ex = meta.tags.find((g) => norm(g.name) === norm(n));
      out.push(h('span', { class: 'chip' + (ex ? '' : ' warn') }, '🏷 #' + n, ex ? null : h('small', {}, 'yeni etiket')));
    }
    if (cmd.priority) out.push(h('span', { class: 'chip' }, `${PRIO_ICON[cmd.priority]} ${PRIORITY_LABEL[cmd.priority]}`));
    if (cmd.dueDate) out.push(h('span', { class: 'chip' }, '📅 ' + formatDateTR(cmd.dueDate)));
    if (cmd.estimateMin != null) out.push(h('span', { class: 'chip' }, '⏱ ' + formatEstimate(cmd.estimateMin)));
    if (cmd.template) out.push(h('span', { class: 'chip' }, '📄 /sablon:' + cmd.template, h('small', {}, 'Enter ile form açılır')));
    for (const e of input.value.trim() ? cmd.errors.filter((x) => !(cmd.template && x.code === 'no_title')) : []) out.push(h('span', { class: 'chip bad' }, '⚠ ' + e.msg));
    chips.replaceChildren(...out);
  };
  const submit = async (confirm = false) => {
    msg.replaceChildren();
    const cmd = parseCommand(input.value);
    const errs = cmd.errors.filter((x) => !(cmd.template && x.code === 'no_title'));
    if (errs.length) { msg.replaceChildren(h('div', { class: 'err' }, errs[0].msg)); return; }
    try {
      const r = await api('POST', `/api/projects/${pid}/quick`, { text: input.value, confirm });
      if (r.needsTemplate) {
        close();
        return P2.openTemplateForm({ pid, meta, tpl: r.template, prefill: r.prefill, onCreated: () => { if (state.proj?.project.id === pid) state.view?.refresh?.(); } });
      }
      if (r.needsConfirm) {
        pendingConfirm = true;
        msg.replaceChildren(h('div', { class: 'confirm-box' }, r.warnings.map((w) => h('div', {}, '⚠ ' + w)),
          h('div', { class: 'row', style: { marginTop: '8px' } }, h('button', { class: 'btn primary sm', onclick: () => submit(true) }, 'Devam et ve oluştur (Enter)'), h('button', { class: 'btn sm', onclick: () => { pendingConfirm = false; msg.replaceChildren(); input.focus(); } }, 'Düzenle'))));
        return;
      }
      close();
      toast(`${r.task.key} oluşturuldu: ${r.task.title}`);
      r.warnings.forEach((w) => toast(w));
      if (state.proj?.project.id === pid) state.view?.refresh?.();
    } catch (e) {
      msg.replaceChildren(h('div', { class: 'err' }, e.message));
    }
  };
  input.addEventListener('input', preview);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(pendingConfirm); }
  });
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.body.append(overlay);
  overlay.append(h('div', { class: 'palette', role: 'dialog', 'aria-label': 'Hızlı görev' },
    projSel, inputWrap, chips, msg,
    h('div', { class: 'hint', style: { marginTop: '10px' } },
      h('code', {}, '@kişi'), ' ', h('code', {}, '#etiket'), ' ', h('code', {}, '!öncelik'), ' (dusuk, orta, yuksek, acil) ', h('code', {}, '^tarih'), ' (12.10, yarin, cuma) ', h('code', {}, '~süre'), ' (4s, 30d) · ',
      h('kbd', {}, 'Enter'), ' oluştur · ', h('kbd', {}, 'Esc'), ' kapat')));
  input.focus();
  preview();
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  else if (e.key === 'Escape' && !$('#palette-overlay')) closeModal();
});

// ---------------------------------------------------------------------- arama ve sorgu dili (FR-15)
const EXAMPLES = [
  'atanan = ben() AND durum != Tamamlandı ORDER BY sonTarih ASC',
  'etiket = #bug AND oncelik IN (yuksek, acil)',
  'sonTarih < bugun() AND durum != Tamamlandı',
  'metin ~ "giriş" AND (etiket = #frontend OR etiket = #mobil)',
  'atanan BOS AND olusturma >= 01.10.2026',
  '@ayse #bug',
];
function caretBox(q, pos, len, message) {
  return h('div', { class: 'caret-box', role: 'alert' },
    h('pre', {}, q), h('pre', {}, ' '.repeat(Math.max(0, pos)) + '^'.repeat(Math.max(1, len))), `Sözdizimi hatası (konum ${pos + 1}): ${message}`);
}
async function renderSearch(el, params) {
  const pid = state.proj.project.id;
  let sort = null;
  let dir = 'asc';
  const inputWrap = h('div', { class: 'ac-wrap', style: { flex: 1 } });
  const input = h('input', { type: 'text', class: 'query-input mono', value: params.get('q') || '', placeholder: 'atanan = @ayse AND etiket = #bug AND durum != Tamamlandı', spellcheck: 'false', autocomplete: 'off' });
  inputWrap.append(input);
  attachAutocomplete(input, () => ({ members: state.proj.members, tags: state.proj.tags }));
  const errBox = h('div', {});
  const savedBar = h('div', { class: 'saved' });
  const results = h('div', {});
  const saveForm = h('div', { class: 'row', hidden: true, style: { margin: '8px 0' } });

  const checkSyntax = () => {
    errBox.replaceChildren();
    try { compileQuery(input.value, { me: state.me.handle }); return true; } catch (e) {
      if (e instanceof QueryError) errBox.replaceChildren(caretBox(input.value, e.pos, e.len, e.message));
      return false;
    }
  };
  const run = async () => {
    if (!checkSyntax()) return;
    try {
      const qs = new URLSearchParams({ q: input.value });
      if (sort) { qs.set('sort', sort); qs.set('dir', dir); }
      const r = await api('GET', `/api/projects/${pid}/search?${qs}`);
      history.replaceState(null, '', projPath('search', '?q=' + encodeURIComponent(input.value)));
      const th = (label, field) => h('th', { class: 'sortable', onclick: () => { dir = sort === field && dir === 'asc' ? 'desc' : 'asc'; sort = field; run(); } }, label, sort === field ? (dir === 'asc' ? ' ▲' : ' ▼') : '');
      results.replaceChildren(
        h('div', { class: 'muted', style: { margin: '6px 0 10px' } }, `${r.count} görev bulundu`),
        r.count ? h('table', { class: 'data' },
          h('thead', {}, h('tr', {}, h('th', {}, 'No'), th('Başlık', 'metin'), th('Durum', 'durum'), th('Atanan', 'atanan'), th('Öncelik', 'oncelik'), th('Son tarih', 'sonTarih'), th('Etiketler', 'etiket'))),
          h('tbody', {}, r.tasks.map((t) => h('tr', { onclick: () => openTask(t.id) },
            h('td', { class: 'key' }, t.key), h('td', { style: { fontWeight: 600 } }, t.title), h('td', {}, t.column.name),
            h('td', {}, t.assignee ? h('span', { class: 'row' }, avatar(t.assignee), t.assignee.name) : h('span', { class: 'muted' }, '—')),
            h('td', {}, prioBadge(t.priority) || h('span', { class: 'muted' }, '—')),
            h('td', {}, t.dueDate ? h('span', { class: 'due' + (t.overdue ? ' over' : '') }, formatDateTR(t.dueDate), t.overdue ? ' ⚠' : '') : h('span', { class: 'muted' }, '—')),
            h('td', {}, h('div', { class: 'card-tags', style: { margin: 0 } }, t.tags.map((g) => tagChip(g)))))))) : h('div', { class: 'panel empty' }, 'Sonuç yok'));
    } catch (e) {
      if (e.data?.syntax) errBox.replaceChildren(caretBox(input.value, e.data.pos, e.data.len, e.message));
      else toast(e.message, 'error');
    }
  };
  const loadSaved = async () => {
    const list = await api('GET', `/api/projects/${pid}/queries`);
    savedBar.replaceChildren(h('span', { class: 'muted', style: { fontWeight: 600 } }, 'Kayıtlı sorgular:'),
      list.length ? list.map((q) => h('span', { class: 'q', title: q.query, onclick: () => { input.value = q.query; sort = null; run(); } }, q.name,
        h('button', { title: 'Sil', onclick: async (e) => { e.stopPropagation(); await api('DELETE', '/api/queries/' + q.id); loadSaved(); } }, '×'))) : h('span', { class: 'muted' }, 'henüz yok'));
  };
  const nameInput = h('input', { type: 'text', placeholder: 'Sorgu adı (örn. Benim açık hatalarım)', style: { maxWidth: '320px' } });
  saveForm.append(nameInput, h('button', { class: 'btn primary', onclick: async () => {
    try { await api('POST', `/api/projects/${pid}/queries`, { name: nameInput.value, query: input.value }); nameInput.value = ''; saveForm.hidden = true; loadSaved(); toast('Sorgu kaydedildi'); } catch (e) { toast(e.message, 'error'); }
  } }, 'Kaydet'), h('button', { class: 'btn', onclick: () => (saveForm.hidden = true) }, 'Vazgeç'));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sort = null; run(); } });
  input.addEventListener('input', checkSyntax);

  const help = h('details', { class: 'help panel', style: { marginTop: '14px' } }, h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, 'Sorgu dili yardımı'),
    h('p', {}, 'Komut satırındaki semboller kısa yol olarak da çalışır: ', h('code', {}, '@ayse #bug'), ' yazmak ', h('code', {}, 'atanan = @ayse AND etiket = #bug'), ' ile aynıdır. Sözcük yazarsanız başlık/açıklamada serbest metin araması yapılır.'),
    h('table', {}, h('tr', {}, h('th', {}, 'Sembol'), h('th', {}, 'Alan'), h('th', {}, 'Örnek')),
      [['@', 'atanan', '@ayse'], ['#', 'etiket', '#bug'], ['!', 'oncelik', '!yuksek (dusuk, orta, yuksek, acil)'], ['^', 'sonTarih', '^12.10, ^yarin, ^cuma']].map((r) => h('tr', {}, r.map((c) => h('td', {}, h('code', {}, c)))))),
    h('p', {}, h('b', {}, 'Alanlar: '), FIELD_NAMES.join(', ')),
    h('p', {}, h('b', {}, 'Operatörler: '), h('code', {}, '='), ' ', h('code', {}, '!='), ' ', h('code', {}, '>'), ' ', h('code', {}, '<'), ' ', h('code', {}, '>='), ' ', h('code', {}, '<='), ' ', h('code', {}, '~'), ' (içerir) ', h('code', {}, 'IN (…)'), ' ', h('code', {}, 'BOS'), ' (alan boş)'),
    h('p', {}, h('b', {}, 'Bağlaçlar: '), 'AND, OR, NOT, parantez · ', h('b', {}, 'Sıralama: '), h('code', {}, 'ORDER BY sonTarih DESC'), ' · ', h('b', {}, 'İşlevler: '), h('code', {}, 'ben()'), ', ', h('code', {}, 'bugun()')),
    h('p', {}, h('b', {}, 'Örnekler (tıklayın):')), EXAMPLES.map((x) => h('code', { class: 'ex mono', onclick: () => { input.value = x; sort = null; run(); } }, x)));

  el.replaceChildren(
    h('div', { class: 'row' }, inputWrap, h('button', { class: 'btn primary', onclick: () => { sort = null; run(); } }, 'Ara'), h('button', { class: 'btn', onclick: () => { if (!input.value.trim()) return toast('Önce bir sorgu yazın', 'error'); if (!checkSyntax()) return; saveForm.hidden = false; nameInput.focus(); } }, '💾 Kaydet')),
    errBox, saveForm, savedBar, results, help);
  state.view = { refresh: () => run() };
  loadSaved();
  await run();
}

// ---------------------------------------------------------------------- Yönetici Proje Panosu (FR-16)
async function renderDashboard(el) {
  const pid = state.proj.project.id;
  const filters = { tag: '', assignee: '', from: '', to: '' };
  const go = (q) => (location.hash = projPath('search', '?q=' + encodeURIComponent(q)));
  const load = async () => {
    const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v));
    const d = await api('GET', `/api/projects/${pid}/dashboard?${qs}`);
    draw(d);
  };
  const draw = (d) => {
    const notDone = `durum != ${quoteVal(d.doneColumnName)}`;
    const maxStatus = Math.max(1, ...d.statusDist.map((s) => s.count));
    const maxLoad = Math.max(1, ...d.workload.map((w) => w.openCount));
    const prioRows = [['acil', 'Acil'], ['yuksek', 'Yüksek'], ['orta', 'Orta'], ['dusuk', 'Düşük'], ['yok', 'Belirsiz']];
    const maxPrio = Math.max(1, ...Object.values(d.priorityDist));
    const w = !!can().writeTask;
    const fbar = h('div', { class: 'panel row wrap', style: { marginBottom: '16px' } },
      h('div', {}, h('label', { class: 'field' }, 'Etiket'), h('select', { onchange: (e) => { filters.tag = e.target.value; load(); } }, h('option', { value: '' }, 'Tümü'), state.proj.tags.map((g) => h('option', { value: g.name, selected: filters.tag === g.name }, g.name)))),
      h('div', {}, h('label', { class: 'field' }, 'Kişi'), h('select', { onchange: (e) => { filters.assignee = e.target.value; load(); } }, h('option', { value: '' }, 'Tümü'), h('option', { value: '-', selected: filters.assignee === '-' }, 'Atanmamış'), state.proj.members.map((m) => h('option', { value: m.handle, selected: filters.assignee === m.handle }, m.name)))),
      h('div', {}, h('label', { class: 'field' }, 'Oluşturulma: başlangıç'), h('input', { type: 'date', value: filters.from, onchange: (e) => { filters.from = e.target.value; load(); } })),
      h('div', {}, h('label', { class: 'field' }, 'bitiş'), h('input', { type: 'date', value: filters.to, onchange: (e) => { filters.to = e.target.value; load(); } })),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => { Object.keys(filters).forEach((k) => (filters[k] = '')); load(); } }, 'Filtreleri temizle'),
      h('button', { class: 'btn', onclick: load }, '↻ Yenile'));

    const riskyTable = d.risky.length ? h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['No', 'Başlık', 'Durum', 'Atanan', 'Son tarih', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, d.risky.map((t) => h('tr', { onclick: () => openTask(t.id) },
        h('td', { class: 'key' }, t.key), h('td', { style: { fontWeight: 600 } }, t.title), h('td', {}, t.column.name),
        h('td', { onclick: (e) => e.stopPropagation() }, w ? h('select', { style: { minWidth: '150px' }, onchange: async (e) => { try { await api('PATCH', '/api/tasks/' + t.id, { assignee: e.target.value || null }); toast('Atanan güncellendi'); load(); } catch (ex) { toast(ex.message, 'error'); } } },
          h('option', { value: '' }, '— Atanmamış —'), state.proj.members.map((m) => h('option', { value: m.handle, selected: t.assignee?.handle === m.handle }, m.name))) : (t.assignee?.name || '—')),
        h('td', { onclick: (e) => e.stopPropagation() }, w ? h('input', { type: 'date', value: t.dueDate, style: { width: '150px' }, onchange: async (e) => { try { await api('PATCH', '/api/tasks/' + t.id, { dueDate: e.target.value || null }); toast('Son tarih güncellendi'); load(); } catch (ex) { toast(ex.message, 'error'); } } }) : formatDateTR(t.dueDate)),
        h('td', {}, t.overdue ? h('span', { class: 'pill-over' }, 'Gecikmiş') : h('span', { class: 'prio p-yuksek' }, '3 gün içinde')))))) : h('div', { class: 'empty' }, '🎉 Riskli görev yok');

    el.replaceChildren(fbar, h('div', { class: 'dash' },
      h('div', { class: 'panel c4' }, h('h3', {}, 'İlerleme özeti'), h('div', { class: 'big' }, `%${d.progress.pct}`), h('div', { class: 'bar ok', style: { marginTop: '12px' } }, h('i', { style: { width: d.progress.pct + '%' } })),
        h('div', { class: 'stat-row' },
          h('div', { class: 'stat', onclick: () => go('ORDER BY sonTarih ASC') }, h('b', {}, d.progress.total), h('span', { class: 'muted' }, 'Toplam')),
          h('div', { class: 'stat', onclick: () => go(`durum = ${quoteVal(d.doneColumnName)}`) }, h('b', {}, d.progress.done), h('span', { class: 'muted' }, 'Tamamlanan')),
          h('div', { class: 'stat', onclick: () => go(notDone) }, h('b', {}, d.progress.open), h('span', { class: 'muted' }, 'Açık')))),
      h('div', { class: 'panel c8' }, h('h3', {}, 'Durum dağılımı ', h('span', { class: 'muted', style: { fontWeight: 400 } }, '(bir sütunda biriken görevler darboğazı gösterir)')),
        d.statusDist.map((s) => h('div', { class: 'hbar', onclick: () => go(`durum = ${quoteVal(s.name)}`) }, h('span', { class: 'lbl' }, s.name), h('div', { class: 'bar' }, h('i', { style: { width: (s.count / maxStatus) * 100 + '%', background: s.kind === 'done' ? 'var(--ok)' : 'var(--accent)' } })), h('span', { class: 'val' }, `${s.count} görev`)))),
      h('div', { class: 'panel c6' }, h('h3', {}, 'Ekip iş yükü ', h('span', { class: 'muted', style: { fontWeight: 400 } }, '(açık görev · toplam tahmini süre)')),
        d.workload.length ? d.workload.map((x) => h('div', { class: 'hbar', style: { gridTemplateColumns: '150px 1fr 250px' }, onclick: () => go(x.user ? `atanan = @${x.user.handle} AND ${notDone}` : `atanan BOS AND ${notDone}`) },
          h('span', { class: 'lbl row' }, avatar(x.user), x.user ? x.user.name : 'Atanmamış'), h('div', { class: 'bar' }, h('i', { style: { width: (x.openCount / maxLoad) * 100 + '%', background: 'var(--warn)' } })), h('span', { class: 'val' }, `${x.openCount} görev · ${x.estimateMin ? formatEstimate(x.estimateMin) : '—'} tahmin · ${x.spentMin ? P2.fmtMin(x.spentMin) : '—'} harcanan`))) : h('div', { class: 'empty' }, 'Açık görev yok')),
      h('div', { class: 'panel c6' }, h('h3', {}, 'Öncelik dağılımı ', h('span', { class: 'muted', style: { fontWeight: 400 } }, '(açık görevler)')),
        prioRows.map(([k, label]) => h('div', { class: 'hbar', onclick: () => go(k === 'yok' ? `oncelik BOS AND ${notDone}` : `oncelik = ${k} AND ${notDone}`) }, h('span', { class: 'lbl' }, k === 'yok' ? label : prioBadge(k)), h('div', { class: 'bar' }, h('i', { style: { width: (d.priorityDist[k] / maxPrio) * 100 + '%', background: k === 'acil' ? 'var(--danger)' : k === 'yuksek' ? 'var(--warn)' : 'var(--accent)' } })), h('span', { class: 'val' }, d.priorityDist[k])))),
      h('div', { class: 'panel c12' }, h('h3', {}, 'Riskli görevler ', h('span', { class: 'muted', style: { fontWeight: 400 } }, '(son tarihi geçmiş veya 3 gün içinde dolacak' + (w ? '; atanan ve tarihi buradan değiştirebilirsiniz)' : ')'))), riskyTable),
      h('div', { class: 'panel c12', id: 'reports-box' }),
      h('div', { class: 'panel c12' }, h('h3', {}, 'Son aktiviteler'), activityList(d.recent))));
    P2.renderReports($('#reports-box'), pid);
  };
  state.view = { refresh: load };
  await load();
}
function activityList(items) {
  return items.length ? h('ul', { class: 'activity' }, items.map((a) => h('li', { style: { cursor: a.taskId ? 'pointer' : 'default' }, onclick: () => a.taskId && a.action !== 'task_deleted' && openTask(a.taskId) },
    h('b', {}, a.user?.name || 'Sistem'), a.taskKey ? h('span', { class: 'key' }, ' ' + a.taskKey) : null, ' · ', a.text, h('span', { class: 'muted' }, ' · ' + timeAgo(a.at))))) : h('div', { class: 'empty' }, 'Henüz aktivite yok');
}

// ---------------------------------------------------------------------- aktivite (FR-14)
async function renderActivity(el) {
  const load = async () => {
    const items = await api('GET', `/api/projects/${state.proj.project.id}/activity?limit=200`);
    el.replaceChildren(h('div', { class: 'panel' }, h('h3', {}, 'Proje aktivitesi'), h('div', { class: 'hint', style: { marginBottom: '8px' } }, 'Kayıtlar değiştirilemez ve silinemez.'), activityList(items)));
  };
  state.view = { refresh: load };
  await load();
}

// ---------------------------------------------------------------------- üyeler ve roller (FR-02, FR-03)
async function renderMembers(el) {
  const draw = () => {
    const pid = state.proj.project.id;
    const manage = can().manageMembers;
    const email = h('input', { type: 'email', placeholder: 'kayıtlı kullanıcının e-postası' });
    const role = h('select', {}, ['takim_uyesi', 'proje_yoneticisi', 'izleyici'].map((r) => h('option', { value: r }, ROLE_LABEL[r])));
    const err = h('div', { class: 'err' });
    const ticks = (on) => (on ? '✓' : '—');
    const matrix = [
      ['Proje oluşturma / silme', 1, 0, 0, 0], ['Üye davet etme, rol atama', 1, 1, 0, 0], ['Kanban sütunlarını düzenleme', 1, 1, 0, 0], ['Görev oluşturma ve düzenleme', 1, 1, 1, 0],
      ['Görev silme', 1, 1, 'Yalnızca kendi açtığı', 0], ['Görev durumunu değiştirme', 1, 1, 1, 0], ['Yorum yazma', 1, 1, 1, 0], ['Yönetici Proje Panosu', 1, 1, 0, 1], ['Projeyi görüntüleme ve arama', 1, 1, 1, 1],
    ];
    el.replaceChildren(
      manage ? h('div', { class: 'panel', style: { marginBottom: '16px' } }, h('h3', {}, 'Üye davet et'), h('div', { class: 'row' }, h('div', { style: { flex: 2 } }, email), h('div', { style: { flex: 1 } }, role), h('button', { class: 'btn primary', onclick: async () => {
        err.textContent = '';
        try { state.proj.members = await api('POST', `/api/projects/${pid}/members`, { email: email.value, role: role.value }); draw(); toast('Üye eklendi'); } catch (e) { err.textContent = e.message; }
      } }, 'Ekle')), err, h('div', { class: 'hint' }, 'Kullanıcı önce sisteme kayıt olmuş olmalıdır.')) : null,
      h('table', { class: 'data', style: { marginBottom: '20px' } }, h('thead', {}, h('tr', {}, ['Üye', 'Kullanıcı adı', 'E-posta', 'Rol'].map((x) => h('th', {}, x)))),
        h('tbody', {}, state.proj.members.map((m) => h('tr', { style: { cursor: 'default' } }, h('td', {}, h('span', { class: 'row' }, avatar(m), m.name)), h('td', { class: 'mono' }, '@' + m.handle), h('td', {}, m.email),
          h('td', {}, manage ? h('select', { style: { width: '180px' }, onchange: async (e) => { try { state.proj.members = await api('PATCH', `/api/projects/${pid}/members/${m.id}`, { role: e.target.value }); toast('Rol güncellendi'); draw(); } catch (ex) { toast(ex.message, 'error'); draw(); } } },
            ['proje_yoneticisi', 'takim_uyesi', 'izleyici'].map((r) => h('option', { value: r, selected: m.role === r }, ROLE_LABEL[r]))) : ROLE_LABEL[m.role]))))),
      h('div', { class: 'panel' }, h('h3', {}, 'Yetki matrisi'), h('table', { class: 'data matrix' }, h('thead', {}, h('tr', {}, ['İşlem', 'Yönetici', 'Proje Yöneticisi', 'Takım Üyesi', 'İzleyici'].map((x) => h('th', {}, x)))),
        h('tbody', {}, matrix.map((r) => h('tr', { style: { cursor: 'default' } }, h('td', {}, r[0]), r.slice(1).map((v) => h('td', {}, typeof v === 'string' ? v : ticks(v)))))))));
  };
  state.view = { refresh: async () => { state.proj = await api('GET', '/api/projects/' + state.proj.project.id); draw(); } };
  draw();
}

// ====================================================================== yönlendirme
async function renderRoute() {
  const hash = location.hash.slice(1) || '/home';
  const [pathPart, qs] = hash.split('?');
  const parts = pathPart.split('/').filter(Boolean);
  const params = new URLSearchParams(qs || '');
  if (!state.me) {
    try { state.me = await api('GET', '/api/me'); } catch { state.me = null; }
  }
  if (!state.me) { state.stream?.close(); state.stream = state.streamKey = null; return renderAuth(); }
  if (parts[0] === 'login') { location.hash = '#/home'; return; }
  renderShell();
  loadNotifications();
  P2.loadTimer();
  try {
    if (parts[0] === 'home') {
      state.proj = null; state.view = null;
      updateTopbar();
      connectStream(0);
      await P2.renderHome($('#main'));
    } else if (parts[0] === 'p' && parts[1]) await renderProjectPage(+parts[1], parts[2] || 'board', params);
    else await renderProjects();
  } catch (e) {
    $('#main').replaceChildren(h('div', { class: 'panel empty' }, 'Bir hata oluştu: ' + e.message));
  }
}
let lastTabKey = '';
window.addEventListener('hashchange', () => {
  // Yalnızca ?task= eklenip çıkarıldığında sayfa baştan çizilmez
  const base = location.hash.split('?')[0];
  const taskOnly = base === lastTabKey && state.proj && location.hash.includes('task=');
  lastTabKey = base;
  if (taskOnly) return openTask(+new URLSearchParams(location.hash.split('?')[1]).get('task'));
  renderRoute();
});
lastTabKey = location.hash.split('?')[0];
setInterval(loadNotifications, 60_000);
renderRoute();
