// Faz 2 arayüzü: dosya eki (FR-07), şablonlar (FR-08), sütun editörü (FR-11), ana sayfa panoları (FR-17),
// zaman takibi (FR-18) ve ilerleme raporları (FR-19).
// app.js'teki yardımcıları `ctx` üzerinden alır (döngüsel içe aktarma olmasın diye).

const MAX_UPLOAD = 10 * 1024 * 1024;

export function createPhase2(ctx) {
  const { h, $, api, state, toast, avatar, prioBadge, tagChip, timeAgo, formatDateTR, formatEstimate, PRIORITIES, PRIORITY_LABEL, PRIO_ICON, attachAutocomplete, norm, can } = ctx;

  // ================================================================ yardımcılar
  const fmtMin = (m) => {
    m = Math.round(m);
    if (m <= 0) return '0 dk';
    if (m < 60) return `${m} dk`;
    const hh = Math.floor(m / 60);
    const mm = m % 60;
    return mm ? `${hh} sa ${mm} dk` : `${hh} sa`;
  };
  const fmtClock = (sec) => {
    sec = Math.max(0, sec);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(Math.floor(sec / 3600))}:${p(Math.floor((sec % 3600) / 60))}:${p(sec % 60)}`;
  };
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const fmtLong = (ms) => {
    const min = Math.round(ms / 60000);
    if (min < 60) return `${Math.max(min, 1)} dk`;
    if (min < 1440) return fmtMin(min);
    const d = Math.floor(min / 1440);
    const hh = Math.round((min % 1440) / 60);
    return hh ? `${d} gün ${hh} sa` : `${d} gün`;
  };
  /** "1s30d", "45d", "2s", "1.5s", "1:30" → dakika; geçersizse null */
  function parseDur(str) {
    const s = String(str).trim().toLowerCase().replace(',', '.');
    let m = s.match(/^(\d+):([0-5]\d)$/);
    if (m) return +m[1] * 60 + +m[2];
    m = s.match(/^(?:(\d+(?:\.\d+)?)\s*(?:saat|sa|s))?\s*(?:(\d+)\s*(?:dk|d))?$/);
    if (m && (m[1] || m[2])) return Math.round(parseFloat(m[1] || 0) * 60 + (+m[2] || 0));
    return null;
  }
  const todayISO = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const addDaysISO = (iso, n) => {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(y, m - 1, d + n);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  };
  const goTask = (projectId, taskId) => {
    const target = `#/p/${projectId}/board?task=${taskId}`;
    if (location.hash === target) ctx.openTask(taskId);
    else location.hash = target;
  };
  const dialog = (title, body, { wide = false } = {}) => {
    const overlay = h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === overlay) close(); } });
    const close = () => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    };
    document.addEventListener('keydown', onKey, true);
    overlay.append(h('div', { class: 'modal', style: { width: wide ? '760px' : '560px' }, role: 'dialog', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('b', { style: { fontSize: '16px' } }, title), h('span', { class: 'spacer' }), h('button', { class: 'btn sm', onclick: close, 'aria-label': 'Kapat' }, '✕')),
      h('div', { style: { padding: '6px 20px 20px' } }, body)));
    document.body.append(overlay);
    return { overlay, close };
  };

  // ================================================================ zaman takibi: üst çubuk sayacı (FR-18)
  async function loadTimer() {
    try { state.timer = (await api('GET', '/api/timer')).timer; } catch { state.timer = null; }
    const slot = $('#timer-slot');
    if (slot) slot.replaceChildren(...[timerChip()].filter(Boolean));
  }
  function timerChip() {
    const t = state.timer;
    if (!t) return null;
    return h('span', { class: 'timer-chip', title: `${t.key} · ${t.title}` },
      h('i', { class: 'rec' }),
      h('a', { href: `#/p/${t.projectId}/board?task=${t.taskId}` }, t.key),
      h('b', { class: 'mono', 'data-live-start': t.startedAt }, fmtClock(Math.floor((Date.now() - t.startedAt) / 1000))),
      h('button', { class: 'btn sm', title: 'Sayacı durdur', 'aria-label': 'Sayacı durdur', onclick: async () => {
        try {
          await api('POST', `/api/tasks/${t.taskId}/timer/stop`, {});
          await loadTimer();
          state.view?.refresh?.();
          state.modal?.refresh?.();
        } catch (e) { toast(e.message, 'error'); }
      } }, '■ Durdur'));
  }
  setInterval(() => {
    const now = Date.now();
    document.querySelectorAll('[data-live-start]').forEach((el) => { el.textContent = fmtClock(Math.floor((now - +el.dataset.liveStart) / 1000)); });
  }, 1000);

  /** Kanban kartı için ek/zaman rozetleri */
  function cardBadges(t) {
    const out = [];
    if (t.attachmentCount) out.push(h('span', { title: `${t.attachmentCount} ek dosya` }, `📎 ${t.attachmentCount}`));
    if (t.estimateMin != null || t.spentSec > 0) {
      const over = t.estimateMin != null && t.spentSec > t.estimateMin * 60;
      const spent = Math.round(t.spentSec / 60);
      out.push(h('span', { class: 'time-badge' + (over ? ' over' : ''), title: over ? 'Harcanan süre tahmini süreyi aştı' : 'Harcanan / tahmini süre' },
        t.timersRunning ? h('i', { class: 'rec', title: 'Sayaç çalışıyor' }) : null, '⏱ ',
        t.estimateMin != null ? `${fmtMin(spent)} / ${fmtMin(t.estimateMin)}` : fmtMin(spent)));
      if (over) out.push(h('span', { class: 'pill-warn' }, 'Süre aşıldı'));
    }
    return out;
  }

  // ================================================================ dosya eki (FR-07)
  async function uploadFile(taskId, file) {
    if (file.size === 0) throw new Error(`“${file.name}” boş bir dosya`);
    if (file.size > MAX_UPLOAD) throw new Error(`“${file.name}” 10 MB sınırını aşıyor (${fmtBytes(file.size)})`);
    const res = await fetch(`/api/tasks/${taskId}/attachments?name=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Yükleme başarısız');
    return data;
  }
  async function uploadMany(taskId, files, after) {
    let ok = 0;
    for (const f of files) {
      try { await uploadFile(taskId, f); ok++; } catch (e) { toast(e.message, 'error'); }
    }
    if (ok) toast(ok === 1 ? 'Dosya eklendi' : `${ok} dosya eklendi`);
    await after?.();
  }
  function lightbox(a) {
    const overlay = h('div', { class: 'overlay lightbox', onclick: () => close() },
      h('img', { src: `/api/attachments/${a.id}`, alt: a.name }), h('div', { class: 'lb-cap' }, a.name));
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
  }
  function attachmentsSection({ detail, w, refresh }) {
    const { task, attachments } = detail;
    const manager = state.proj?.can.deleteAnyTask;
    const picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      await uploadMany(task.id, files, async () => { await refresh(); state.view?.refresh?.(); });
    } });
    const zone = h('div', { class: 'dropzone' + (w ? '' : ' ro') },
      attachments.length
        ? h('div', { class: 'att-list' }, attachments.map((a) => h('div', { class: 'att' },
            a.image
              ? h('img', { class: 'att-thumb', src: `/api/attachments/${a.id}`, alt: a.name, loading: 'lazy', title: 'Büyütmek için tıklayın', onclick: () => lightbox(a) })
              : h('div', { class: 'att-icon' }, /\.(log|txt)$/i.test(a.name) ? '🧾' : '📄'),
            h('div', { class: 'att-meta' },
              h('div', { class: 'att-name', title: a.name }, a.name),
              h('div', { class: 'muted', style: { fontSize: '12px' } }, `${fmtBytes(a.size)} · ${a.user.name} · ${timeAgo(a.at)}`),
              h('div', { class: 'row', style: { gap: '6px', marginTop: '4px' } },
                h('a', { class: 'btn sm', href: `/api/attachments/${a.id}?download=1`, download: a.name }, 'İndir'),
                a.image ? h('button', { class: 'btn sm', onclick: () => lightbox(a) }, 'Önizle') : null,
                w && (a.user.id === state.me.id || manager)
                  ? h('button', { class: 'btn sm danger', onclick: async () => {
                      if (!confirm(`“${a.name}” silinsin mi?`)) return;
                      try { await api('DELETE', '/api/attachments/' + a.id); await refresh(); state.view?.refresh?.(); } catch (e) { toast(e.message, 'error'); }
                    } }, 'Sil') : null)))))
        : h('div', { class: 'muted' }, w ? 'Henüz dosya yok. Ekran görüntüsü veya log dosyası ekleyebilirsiniz.' : 'Bu göreve dosya eklenmemiş.'));
    if (w) {
      zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
      zone.addEventListener('dragleave', () => zone.classList.remove('over'));
      zone.addEventListener('drop', async (e) => {
        e.preventDefault();
        zone.classList.remove('over');
        await uploadMany(task.id, [...e.dataTransfer.files], async () => { await refresh(); state.view?.refresh?.(); });
      });
    }
    return h('div', {},
      h('div', { class: 'section-title row' }, `Ekler (${attachments.length})`, h('span', { class: 'spacer' }),
        w ? [picker, h('button', { class: 'btn sm', onclick: () => picker.click() }, '📎 Dosya ekle')] : null),
      zone,
      w ? h('div', { class: 'hint', style: { marginTop: '4px' } }, 'Dosya başına en fazla 10 MB · sürükleyip bırakabilir veya Ctrl+V ile görsel yapıştırabilirsiniz.') : null);
  }

  // ================================================================ zaman takibi bölümü (FR-18)
  function timeSection({ detail, w, refresh }) {
    const { task, timeEntries } = detail;
    const manager = state.proj?.can.deleteAnyTask;
    const mine = timeEntries.find((e) => e.running && e.user.id === state.me.id);
    const others = timeEntries.filter((e) => e.running && e.user.id !== state.me.id);
    const spentMin = task.spentSec / 60;
    const over = task.estimateMin != null && task.spentSec > task.estimateMin * 60;
    const pct = task.estimateMin ? Math.min(100, Math.round((task.spentSec / (task.estimateMin * 60)) * 100)) : 0;
    const done = async () => { await refresh(); state.view?.refresh?.(); loadTimer(); };

    const startStop = mine
      ? h('button', { class: 'btn', onclick: async () => {
          try { await api('POST', `/api/tasks/${task.id}/timer/stop`, {}); await done(); } catch (e) { toast(e.message, 'error'); }
        } }, '■ Durdur ', h('b', { class: 'mono', 'data-live-start': mine.startedAt }, fmtClock(Math.floor((Date.now() - mine.startedAt) / 1000))))
      : w ? h('button', { class: 'btn primary', onclick: async () => {
          try { await api('POST', `/api/tasks/${task.id}/timer/start`, {}); await done(); } catch (e) {
            if (e.data?.code === 'timer_running' && confirm(`${e.data.running.key} görevinde çalışan bir sayacınız var.\nAynı anda yalnızca bir sayaç çalışabilir. O sayacı durdurup bu görevde başlatılsın mı?`)) {
              try { await api('POST', `/api/tasks/${task.id}/timer/start`, { switch: true }); await done(); } catch (e2) { toast(e2.message, 'error'); }
            } else if (e.data?.code !== 'timer_running') toast(e.message, 'error');
          }
        } }, '▶ Sayacı başlat') : null;

    const dur = h('input', { type: 'text', placeholder: 'örn. 1s30d, 45d, 2s', 'aria-label': 'Süre' });
    const date = h('input', { type: 'date', value: todayISO(), max: todayISO(), 'aria-label': 'Tarih' });
    const note = h('input', { type: 'text', placeholder: 'Not (isteğe bağlı)', maxlength: 200, 'aria-label': 'Not' });
    const addManual = async () => {
      const min = parseDur(dur.value);
      if (min == null || min < 1 || min > 1440) return toast('Süre biçimi: 1s30d, 45d veya 2s (en fazla 24 saat)', 'error');
      try { await api('POST', `/api/tasks/${task.id}/time`, { minutes: min, date: date.value || undefined, note: note.value }); toast('Süre eklendi'); await done(); } catch (e) { toast(e.message, 'error'); }
    };
    dur.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addManual(); } });

    return h('div', {},
      h('label', { class: 'field' }, 'Zaman takibi'),
      h('div', { class: 'time-sum' + (over ? ' over' : '') },
        h('b', {}, fmtMin(spentMin)), h('span', { class: 'muted' }, task.estimateMin != null ? ` / ${fmtMin(task.estimateMin)} tahmini` : ' harcandı'),
        over ? h('span', { class: 'pill-warn', style: { marginLeft: '8px' } }, `Süre aşıldı (+${fmtMin(spentMin - task.estimateMin)})`) : null),
      task.estimateMin != null ? h('div', { class: 'bar' + (over ? ' warn' : ''), style: { margin: '6px 0 10px' } }, h('i', { style: { width: pct + '%' } })) : h('div', { class: 'hint', style: { margin: '4px 0 8px' } }, 'Tahmini süre girerseniz karşılaştırma görünür.'),
      startStop ? h('div', { style: { marginBottom: '8px' } }, startStop) : null,
      others.length ? h('div', { class: 'hint', style: { marginBottom: '8px' } }, `Sayaç çalışıyor: ${others.map((e) => e.user.name).join(', ')}`) : null,
      w ? h('div', { class: 'time-form' }, dur, date, note, h('button', { class: 'btn', onclick: addManual }, '+ Elle süre ekle')) : null,
      timeEntries.length ? h('details', { style: { marginTop: '8px' } }, h('summary', { class: 'hint', style: { cursor: 'pointer' } }, `Kayıtlar (${timeEntries.length})`),
        h('ul', { class: 'activity' }, timeEntries.map((e) => h('li', {},
          h('b', {}, e.user.name), ' · ', e.kind === 'timer' ? '⏱ ' : '✎ ', e.running ? h('span', { class: 'mono', 'data-live-start': e.startedAt }, fmtClock(e.seconds)) : fmtMin(e.seconds / 60), e.note ? ` · ${e.note}` : '',
          h('span', { class: 'muted' }, ` · ${new Date(e.startedAt).toLocaleDateString('tr-TR')}`),
          !e.running && w && (e.user.id === state.me.id || manager)
            ? h('button', { class: 'btn sm ghost danger', style: { float: 'right' }, title: 'Kaydı sil', onclick: async () => {
                if (!confirm('Bu süre kaydı silinsin mi?')) return;
                try { await api('DELETE', '/api/time/' + e.id); await done(); } catch (ex) { toast(ex.message, 'error'); }
              } }, '✕') : null)))) : null);
  }

  // ================================================================ şablonlar (FR-08)
  async function saveAsTemplate(task) {
    const name = prompt('Şablon adı (boşluksuz; komut satırında /sablon:ad ile çağrılır, örn. sunum):', '');
    if (!name) return;
    try {
      const t = await api('POST', `/api/projects/${task.projectId}/templates`, { name: name.trim(), fromTaskId: task.id });
      toast(`“${t.name}” şablonu kaydedildi — komutla çağırmak için /sablon:${t.name}`);
    } catch (e) { toast(e.message, 'error'); }
  }

  /** Şablon formu. prefill: komut satırından gelen alanlar. */
  async function openTemplateForm({ pid, meta, tpl, prefill = {}, onCreated }) {
    meta ||= await api('GET', '/api/projects/' + pid);
    const bug = tpl.kind === 'bug';
    const initTags = [...new Set([...(tpl.tags || []), ...(prefill.tags || [])])];
    const field = (label, el, { required = false, hint = '' } = {}) =>
      h('div', {}, h('label', { class: 'field' }, label, required ? h('span', { class: 'req', title: 'Zorunlu' }, ' *') : null), el, hint ? h('div', { class: 'hint' }, hint) : null);
    const title = h('input', { type: 'text', value: prefill.title || tpl.title || '', placeholder: 'Görev başlığı', maxlength: 200 });
    const assignee = h('select', {}, h('option', { value: '' }, '— Atanmamış —'), meta.members.map((m) => h('option', { value: m.handle, selected: prefill.assignee === m.handle }, `${m.name} (@${m.handle})`)));
    const prio = h('select', {}, h('option', { value: '' }, '— Belirsiz —'), PRIORITIES.map((p) => h('option', { value: p, selected: (prefill.priority || tpl.priority) === p }, `${PRIO_ICON[p]} ${PRIORITY_LABEL[p]}`)));
    const due = h('input', { type: 'date', value: prefill.dueDate || '' });
    const estVal = prefill.estimateMin ?? tpl.estimateMin;
    const est = h('input', { type: 'text', placeholder: 'örn. 4s veya 30d', value: estVal != null ? (estVal % 60 === 0 ? `${estVal / 60}s` : `${estVal}d`) : '' });
    const tagWrap = h('div', { class: 'ac-wrap' });
    const tags = h('input', { type: 'text', value: initTags.map((t) => '#' + t).join(' ') + (initTags.length ? ' ' : ''), placeholder: '#etiket #baska', autocomplete: 'off' });
    tagWrap.append(tags);
    attachAutocomplete(tags, () => ({ tags: meta.tags }));
    const err = h('div', { class: 'err', role: 'alert' });

    const inputs = {};
    let bodyFields;
    if (bug) {
      inputs.browser = h('input', { type: 'text', placeholder: 'örn. Chrome 141' });
      inputs.os = h('input', { type: 'text', placeholder: 'örn. Windows 11' });
      inputs.version = h('input', { type: 'text', placeholder: 'örn. 1.4.2' });
      inputs.steps = h('textarea', { rows: 4, placeholder: '1. …\n2. …' });
      inputs.expected = h('textarea', { rows: 2 });
      inputs.actual = h('textarea', { rows: 3 });
      inputs.shot = h('input', { type: 'file', accept: 'image/*', multiple: true });
      inputs.log = h('input', { type: 'file', multiple: true });
      bodyFields = [
        h('div', { class: 'section-title', style: { marginTop: '4px' } }, 'Ortam'),
        h('div', { class: 'grid3' }, field('Tarayıcı', inputs.browser), field('İşletim sistemi', inputs.os), field('Sürüm', inputs.version)),
        field('Yeniden üretme adımları', inputs.steps, { required: true }),
        h('div', { class: 'grid2' }, field('Beklenen sonuç', inputs.expected), field('Gerçekleşen sonuç', inputs.actual, { required: true })),
        h('div', { class: 'grid2' }, field('Ekran görüntüsü', inputs.shot, { hint: 'Görev oluşturulunca ek olarak yüklenir' }), field('Hata logu', inputs.log, { hint: 'Dosya başına en fazla 10 MB' })),
      ];
    } else {
      inputs.description = h('textarea', { rows: 5 }, tpl.description || '');
      bodyFields = [field('Açıklama', inputs.description)];
    }
    const submit = h('button', { class: 'btn primary', onclick: async () => {
      err.textContent = '';
      Object.values(inputs).forEach((i) => i.classList?.remove('invalid'));
      if (!title.value.trim()) { err.textContent = 'Görev başlığı gerekli'; title.focus(); return; }
      if (bug) {
        for (const [k, label] of [['steps', 'Yeniden üretme adımları'], ['actual', 'Gerçekleşen sonuç']]) {
          if (!inputs[k].value.trim()) { err.textContent = `Zorunlu alan eksik: ${label}`; inputs[k].classList.add('invalid'); inputs[k].focus(); return; }
        }
      }
      let estimateMin = null;
      if (est.value.trim()) {
        estimateMin = ctx.parseEstimate(est.value.trim());
        if (estimateMin == null) { err.textContent = 'Tahmini süre biçimi: 4s (saat) veya 30d (dakika)'; est.focus(); return; }
      }
      const body = {
        template: tpl.id, title: title.value.trim(), assignee: assignee.value || undefined, priority: prio.value || undefined,
        dueDate: due.value || undefined, estimateMin: estimateMin ?? undefined,
        tags: tags.value.split(/\s+/).map((t) => t.replace(/^#/, '')).filter(Boolean),
      };
      if (bug) body.values = Object.fromEntries(['browser', 'os', 'version', 'steps', 'expected', 'actual'].map((k) => [k, inputs[k].value]));
      else body.description = inputs.description.value;
      submit.disabled = true;
      try {
        const task = await api('POST', `/api/projects/${pid}/tasks/from-template`, body);
        if (bug) await uploadMany(task.id, [...inputs.shot.files, ...inputs.log.files]);
        dlg.close();
        toast(`${task.key} oluşturuldu: ${task.title}`);
        if (state.proj?.project.id === pid) state.view?.refresh?.();
        onCreated?.(task);
      } catch (e) {
        err.textContent = e.message;
        if (e.data?.field && inputs[e.data.field]) { inputs[e.data.field].classList.add('invalid'); inputs[e.data.field].focus(); }
        submit.disabled = false;
      }
    } }, 'Oluştur');
    const dlg = dialog(`${bug ? '🐞 ' : '📄 '}${tpl.label || tpl.name} şablonu`, h('div', { class: 'form-grid' },
      field('Başlık', title, { required: true }),
      h('div', { class: 'grid2' }, field('Atanan', assignee), field('Öncelik', prio)),
      h('div', { class: 'grid2' }, field('Son tarih', due), field('Tahmini süre', est)),
      field('Etiketler', tagWrap),
      bodyFields, err,
      h('div', { class: 'row' }, submit, h('button', { class: 'btn', onclick: () => dlg.close() }, 'Vazgeç'))), { wide: true });
    title.focus();
  }

  async function renderTemplates(el) {
    const pid = state.proj.project.id;
    const meta = state.proj;
    const draw = async () => {
      const list = await api('GET', `/api/projects/${pid}/templates`);
      const writable = !!can().writeTask;
      const name = h('input', { type: 'text', placeholder: 'ad (örn. sunum)', maxlength: 30 });
      const title = h('input', { type: 'text', placeholder: 'Varsayılan başlık' });
      const prio = h('select', {}, h('option', { value: '' }, '— Öncelik —'), PRIORITIES.map((p) => h('option', { value: p }, `${PRIO_ICON[p]} ${PRIORITY_LABEL[p]}`)));
      const est = h('input', { type: 'text', placeholder: 'Tahmini süre (4s)' });
      const tags = h('input', { type: 'text', placeholder: '#etiket #baska' });
      const desc = h('textarea', { rows: 3, placeholder: 'Varsayılan açıklama' });
      const err = h('div', { class: 'err' });
      const create = writable ? h('div', { class: 'panel', style: { marginBottom: '16px' } },
        h('h3', {}, 'Yeni şablon'),
        h('div', { class: 'form-grid' },
          h('div', { class: 'grid2' }, name, title),
          h('div', { class: 'grid3' }, prio, est, tags),
          desc, err,
          h('div', {}, h('button', { class: 'btn primary', onclick: async () => {
            err.textContent = '';
            const m = est.value.trim() ? ctx.parseEstimate(est.value.trim()) : null;
            if (est.value.trim() && m == null) { err.textContent = 'Tahmini süre biçimi: 4s veya 30d'; return; }
            try {
              await api('POST', `/api/projects/${pid}/templates`, { name: name.value.trim(), title: title.value, description: desc.value, priority: prio.value || null, estimateMin: m, tags: tags.value.split(/\s+/).map((t) => t.replace(/^#/, '')).filter(Boolean) });
              toast('Şablon oluşturuldu');
              draw();
            } catch (e) { err.textContent = e.message; }
          } }, 'Şablon oluştur'))),
        h('div', { class: 'hint', style: { marginTop: '8px' } }, 'Var olan bir görevi şablon yapmak için görev penceresindeki “Şablon olarak kaydet” düğmesini de kullanabilirsiniz.')) : null;
      el.replaceChildren(
        create,
        h('table', { class: 'data' },
          h('thead', {}, h('tr', {}, ['Şablon', 'Komut', 'İçerik', ''].map((x) => h('th', {}, x)))),
          h('tbody', {}, list.map((t) => h('tr', { style: { cursor: 'default' } },
            h('td', { style: { fontWeight: 600 } }, t.builtin ? '🐞 ' : '📄 ', t.label, t.builtin ? h('span', { class: 'code-pill', style: { marginLeft: '8px' } }, 'hazır') : null),
            h('td', {}, h('code', { class: 'mono' }, `/sablon:${t.name}`)),
            h('td', {}, t.builtin
              ? h('span', { class: 'muted' }, 'Ortam (tarayıcı / işletim sistemi / sürüm), yeniden üretme adımları*, beklenen ve gerçekleşen sonuç*, ekran görüntüsü, hata logu  (* zorunlu)')
              : h('span', {}, t.title, ' ', t.priority ? prioBadge(t.priority) : null, t.estimateMin != null ? ` · ⏱ ${fmtMin(t.estimateMin)}` : '', ' ', h('span', { class: 'card-tags', style: { display: 'inline-flex', margin: 0 } }, t.tags.map((g) => h('span', { class: 'tag', style: { '--c': '#888' } }, h('i'), g))))),
            h('td', { style: { whiteSpace: 'nowrap' } },
              writable ? h('button', { class: 'btn sm primary', onclick: () => openTemplateForm({ pid, meta: state.proj, tpl: t }) }, 'Kullan') : null, ' ',
              !t.builtin && writable && (t.creatorId === state.me.id || can().deleteAnyTask)
                ? h('button', { class: 'btn sm danger', onclick: async () => { if (confirm(`“${t.name}” şablonu silinsin mi?`)) { await api('DELETE', '/api/templates/' + t.id); draw(); } } }, 'Sil') : null))))),
        h('div', { class: 'hint', style: { marginTop: '10px' } }, 'Komut satırında (Ctrl+K) ', h('code', {}, 'Başlık @kişi ^cuma /sablon:ad'), ' yazınca şablonun formu, komuttaki alanlar dolu olarak açılır.'));
    };
    state.view = { refresh: draw };
    await draw();
  }

  // ================================================================ sütun editörü (FR-11)
  const KIND_OPTS = [['todo', 'Bekleyen'], ['progress', 'Devam eden'], ['custom', 'Ara aşama'], ['done', 'Tamamlanan']];
  async function openColumnsEditor() {
    const pid = state.proj.project.id;
    let busy = false;
    const reload = async () => {
      state.proj = await api('GET', '/api/projects/' + pid);
      await state.view?.refresh?.();
      draw();
    };
    const act = async (fn) => {
      if (busy) return;
      busy = true;
      try { await fn(); await reload(); } catch (e) { toast(e.message, 'error'); await reload(); } finally { busy = false; }
    };
    const body = h('div', {});
    const dlg = dialog('Sütunları düzenle', body, { wide: true });
    const draw = () => {
      const cols = state.proj.columns;
      const countOf = (id) => (state.tasks || []).filter((t) => t.column.id === id).length;
      const newName = h('input', { type: 'text', placeholder: 'Yeni sütun adı (örn. Kod İncelemesi)', maxlength: 30 });
      const newKind = h('select', { style: { width: '170px' } }, KIND_OPTS.map(([v, l]) => h('option', { value: v, selected: v === 'custom' }, l)));
      const add = () => act(async () => {
        await api('POST', `/api/projects/${pid}/columns`, { name: newName.value, kind: newKind.value });
        toast('Sütun eklendi');
      });
      newName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
      body.replaceChildren(
        h('div', { class: 'hint', style: { marginBottom: '10px' } }, 'Sütunları yeniden adlandırın, ▲▼ ile sıralayın veya silin. Her projede en az iki sütun ve en az bir “Tamamlanan” sütun bulunur. Tür; ilerleme yüzdesini ve raporları belirler.'),
        h('table', { class: 'data' },
          h('thead', {}, h('tr', {}, ['Sıra', 'Ad', 'Tür', 'Görev', ''].map((x) => h('th', {}, x)))),
          h('tbody', {}, cols.map((c, i) => h('tr', { style: { cursor: 'default' } },
            h('td', { style: { whiteSpace: 'nowrap' } },
              h('button', { class: 'btn sm', disabled: i === 0, 'aria-label': `${c.name} sütununu yukarı al`, onclick: () => act(() => api('POST', `/api/projects/${pid}/columns/reorder`, { order: swap(cols, i, i - 1) })) }, '▲'), ' ',
              h('button', { class: 'btn sm', disabled: i === cols.length - 1, 'aria-label': `${c.name} sütununu aşağı al`, onclick: () => act(() => api('POST', `/api/projects/${pid}/columns/reorder`, { order: swap(cols, i, i + 1) })) }, '▼')),
            h('td', {}, h('input', { type: 'text', value: c.name, maxlength: 30, 'aria-label': 'Sütun adı', onchange: (e) => act(() => api('PATCH', '/api/columns/' + c.id, { name: e.target.value })) })),
            h('td', {}, h('select', { 'aria-label': 'Sütun türü', onchange: (e) => act(() => api('PATCH', '/api/columns/' + c.id, { kind: e.target.value })) },
              KIND_OPTS.map(([v, l]) => h('option', { value: v, selected: c.kind === v || (v === 'custom' && c.kind === 'qa') }, l)))),
            h('td', { class: 'muted' }, state.tasks ? countOf(c.id) : '—'),
            h('td', {}, h('button', { class: 'btn sm danger', disabled: cols.length <= 2, title: cols.length <= 2 ? 'Her projede en az iki sütun bulunmalıdır' : '', onclick: () => deleteColumn(c) }, 'Sil')))))),
        h('div', { class: 'row', style: { marginTop: '14px' } }, h('div', { style: { flex: 1 } }, newName), newKind, h('button', { class: 'btn primary', onclick: add }, '+ Sütun ekle')));
    };
    const swap = (cols, a, b) => {
      const ids = cols.map((c) => c.id);
      [ids[a], ids[b]] = [ids[b], ids[a]];
      return ids;
    };
    const deleteColumn = (c) => {
      if (!confirm(`“${c.name}” sütunu silinsin mi?`)) return;
      act(async () => {
        try {
          await api('DELETE', '/api/columns/' + c.id);
          toast('Sütun silindi');
        } catch (e) {
          if (e.data?.code !== 'needs_target') throw e;
          // içinde görev var → hedef sütunu sor
          const others = state.proj.columns.filter((x) => x.id !== c.id);
          const target = await askTarget(c, e.data.count, others);
          if (!target) return;
          await api('DELETE', `/api/columns/${c.id}?moveTo=${target}`);
          toast(`${e.data.count} görev taşındı, sütun silindi`);
        }
      });
    };
    const askTarget = (c, count, others) =>
      new Promise((resolve) => {
        const sel = h('select', {}, others.map((o) => h('option', { value: o.id }, o.name)));
        const d = dialog('Görevler nereye taşınsın?', h('div', { class: 'form-grid' },
          h('div', {}, `“${c.name}” sütununda ${count} görev var. Silmeden önce görevlerin taşınacağı sütunu seçin:`),
          sel,
          h('div', { class: 'row' },
            h('button', { class: 'btn primary', onclick: () => { d.close(); resolve(+sel.value); } }, 'Taşı ve sütunu sil'),
            h('button', { class: 'btn', onclick: () => { d.close(); resolve(null); } }, 'Vazgeç'))));
        d.overlay.addEventListener('remove', () => resolve(null));
      });
    draw();
  }

  // ================================================================ ana sayfa: kişisel modüler pano (FR-17)
  const PANEL_TITLES = { my_tasks: 'Bana atanan görevler', due_soon: 'Son tarihi yaklaşan görevlerim', notifications: 'Son bildirimler', saved_query: 'Kayıtlı sorgu' };
  async function renderHome(main) {
    let editing = false;
    let home = null;
    let queries = [];
    const save = async (panels) => {
      try { home = await api('PUT', '/api/home/layout', { panels: panels.map(({ id, type, config }) => ({ id, type, config })) }); draw(); } catch (e) { toast(e.message, 'error'); }
    };
    const load = async () => {
      home = await api('GET', '/api/home');
      draw();
    };
    const taskRow = (it) => h('div', { class: 'row-item', tabindex: 0, role: 'button', onclick: () => goTask(it.projectId, it.id), onkeydown: (e) => { if (e.key === 'Enter') goTask(it.projectId, it.id); } },
      h('span', { class: 'key' }, it.key), h('span', { class: 'ri-title' }, it.title), prioBadge(it.priority),
      it.dueDate ? h('span', { class: 'due' + (it.overdue ? ' over' : '') }, '📅 ' + formatDateTR(it.dueDate).slice(0, 5), it.overdue ? ' · Gecikmiş' : '') : null,
      h('span', { class: 'muted ri-proj' }, it.projectName || it.column || ''));
    const panelBody = (p) => {
      const d = p.data;
      if (d.error) return h('div', { class: 'empty err' }, d.error);
      if (p.type === 'notifications') {
        return d.items.length ? d.items.map((n) => h('div', { class: 'row-item notif-row' + (n.read ? '' : ' unread'), tabindex: 0, role: 'button', onclick: async () => {
          await api('POST', `/api/notifications/${n.id}/read`, {});
          ctx.loadNotifications();
          if (n.projectId && n.taskId) goTask(n.projectId, n.taskId); else load();
        } }, h('span', { class: 'dot' }), h('span', { class: 'ri-title' }, n.message), h('span', { class: 'muted' }, timeAgo(n.at)))) : h('div', { class: 'empty' }, 'Henüz bildirim yok');
      }
      const empty = p.type === 'due_soon' ? '🎉 Önümüzdeki 7 günde dolacak görev yok' : p.type === 'saved_query' ? 'Sorgu sonucu boş' : 'Size atanmış açık görev yok';
      return d.items.length ? [d.items.map(taskRow), d.total > d.items.length ? h('div', { class: 'hint', style: { padding: '8px 4px' } }, `ve ${d.total - d.items.length} görev daha…`) : null] : h('div', { class: 'empty' }, empty);
    };
    const panelTitle = (p) => {
      if (p.type === 'saved_query') return p.data.name ? `Sorgu: ${p.data.name}` : PANEL_TITLES.saved_query;
      return PANEL_TITLES[p.type];
    };
    const panelCount = (p) => {
      const d = p.data;
      if (d.error) return null;
      if (p.type === 'notifications') return d.unread ? `${d.unread} okunmamış` : null;
      return `${d.total}`;
    };
    function draw() {
      const panels = home.panels;
      const move = (i, dir) => {
        const next = [...panels];
        const j = i + dir;
        if (j < 0 || j >= next.length) return;
        [next[i], next[j]] = [next[j], next[i]];
        save(next);
      };
      const typeSel = h('select', { 'aria-label': 'Eklenecek panel' },
        ['my_tasks', 'due_soon', 'notifications'].map((t) => h('option', { value: t }, PANEL_TITLES[t])),
        queries.map((q) => h('option', { value: 'q:' + q.id }, `Kayıtlı sorgu: ${q.name} (${q.projectCode})`)));
      const addPanel = () => {
        const v = typeSel.value;
        const entry = v.startsWith('q:') ? { type: 'saved_query', config: { queryId: +v.slice(2) } } : { type: v, config: {} };
        save([...panels, entry]);
      };
      main.replaceChildren(
        h('div', { class: 'page-title' }, h('h1', {}, 'Ana Sayfa'), h('span', { class: 'muted' }, `Merhaba ${state.me.name.split(' ')[0]}`), h('span', { class: 'spacer' }),
          h('button', { class: 'btn' + (editing ? ' primary' : ''), onclick: async () => {
            editing = !editing;
            if (editing) queries = await api('GET', '/api/home/queries').catch(() => []);
            draw();
          } }, editing ? '✓ Düzeni bitir' : '✎ Düzenle')),
        editing ? h('div', { class: 'panel row', style: { marginBottom: '16px' } }, h('b', {}, 'Panel ekle:'), h('div', { style: { flex: 1, maxWidth: '420px' } }, typeSel), h('button', { class: 'btn primary', onclick: addPanel }, '+ Ekle'),
          h('span', { class: 'hint' }, queries.length ? '' : 'Arama sekmesinde kaydettiğiniz sorguları da panel olarak ekleyebilirsiniz.'), h('span', { class: 'hint', style: { marginLeft: 'auto' } }, 'Düzen otomatik kaydedilir.')) : null,
        panels.length
          ? h('div', { class: 'home-grid' }, panels.map((p, i) => h('div', { class: 'panel home-panel' },
              h('div', { class: 'hp-head' }, h('h3', {}, panelTitle(p), panelCount(p) ? h('span', { class: 'count-pill' }, panelCount(p)) : null), h('span', { class: 'spacer' }),
                p.type === 'saved_query' && p.data.projectId && !p.data.error ? h('a', { class: 'btn sm', href: `#/p/${p.data.projectId}/search?q=${encodeURIComponent(p.data.query)}`, title: 'Aramada aç' }, 'Aç ›') : null,
                editing ? [
                  h('button', { class: 'btn sm', disabled: i === 0, title: 'Öne al', 'aria-label': 'Paneli öne al', onclick: () => move(i, -1) }, '‹'),
                  h('button', { class: 'btn sm', disabled: i === panels.length - 1, title: 'Sona al', 'aria-label': 'Paneli sona al', onclick: () => move(i, 1) }, '›'),
                  h('button', { class: 'btn sm danger', title: 'Paneli kaldır', 'aria-label': 'Paneli kaldır', onclick: () => save(panels.filter((x) => x.id !== p.id)) }, '✕')] : null),
              h('div', { class: 'hp-body' }, panelBody(p)))))
          : h('div', { class: 'panel empty' }, 'Hiç panel yok. ', h('a', { href: '#', onclick: async (e) => { e.preventDefault(); editing = true; queries = await api('GET', '/api/home/queries').catch(() => []); draw(); } }, 'Düzenle'), ' diyerek panel ekleyin.'));
    }
    state.view = { refresh: load, onNotify: load };
    await load();
  }

  // ================================================================ ilerleme raporları (FR-19)
  const NS = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs = {}, ...kids) => {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
    for (const k of kids.flat(Infinity)) if (k != null) el.append(k.nodeType ? k : document.createTextNode(k));
    return el;
  };
  function niceTicks(max) {
    if (max <= 0) return [0, 1, 2];
    const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
    const step = steps.find((s) => max / s <= 5) || 1000;
    const top = Math.ceil(max / step) * step;
    const out = [];
    for (let v = 0; v <= top; v += step) out.push(v);
    return out;
  }
  const dm = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  const reportRange = { from: null, to: null };

  function tooltipWrap(svgEl, summary) {
    const tip = h('div', { class: 'viz-tip', hidden: true, role: 'status' });
    const wrap = h('div', { class: 'viz-wrap' }, svgEl, tip);
    svgEl.setAttribute('role', 'img');
    svgEl.setAttribute('aria-label', summary);
    return { wrap, tip };
  }
  function showTip(tip, wrap, svgEl, vbW, vbH, x, y, html) {
    const r = svgEl.getBoundingClientRect();
    tip.replaceChildren(...html);
    tip.hidden = false;
    const px = (x / vbW) * r.width;
    const py = (y / vbH) * r.height;
    const w = tip.offsetWidth;
    tip.style.left = Math.max(4, Math.min(r.width - w - 4, px + 12)) + 'px';
    tip.style.top = Math.max(0, py - tip.offsetHeight - 10) + 'px';
  }

  function burndownChart(rows) {
    const W = 760, H = 280, m = { l: 40, r: 64, t: 18, b: 34 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const ticks = niceTicks(Math.max(...rows.map((r) => r.remaining)));
    const yMax = ticks.at(-1);
    const x = (i) => m.l + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
    const y = (v) => m.t + ih - (v / yMax) * ih;
    const el = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz', preserveAspectRatio: 'xMidYMid meet' });
    for (const t of ticks) {
      el.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), class: 'viz-grid' }), svg('text', { x: m.l - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'viz-axis' }, t));
    }
    const every = Math.max(1, Math.ceil(rows.length / 7));
    rows.forEach((r, i) => { if (i % every === 0 || i === rows.length - 1) el.append(svg('text', { x: x(i), y: H - 10, 'text-anchor': 'middle', class: 'viz-axis' }, dm(r.date))); });
    const line = rows.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(r.remaining).toFixed(1)}`).join(' ');
    el.append(
      svg('path', { d: `${line} L${x(rows.length - 1)},${y(0)} L${x(0)},${y(0)} Z`, class: 'viz-area' }),
      svg('path', { d: line, class: 'viz-line' }));
    const last = rows.at(-1);
    el.append(
      svg('circle', { cx: x(rows.length - 1), cy: y(last.remaining), r: 4, class: 'viz-dot' }),
      svg('text', { x: x(rows.length - 1) + 10, y: y(last.remaining) + 4, class: 'viz-label' }, last.remaining),
      svg('text', { x: x(rows.length - 1) + 10, y: y(last.remaining) + 18, class: 'viz-axis' }, 'kalan'));
    const cross = svg('line', { y1: m.t, y2: m.t + ih, class: 'viz-cross', visibility: 'hidden' });
    const hov = svg('circle', { r: 4, class: 'viz-dot', visibility: 'hidden' });
    const hit = svg('rect', { x: m.l, y: m.t, width: iw, height: ih, fill: 'transparent' });
    el.append(cross, hov, hit);
    const { wrap, tip } = tooltipWrap(el, `Burndown grafiği: ${dm(rows[0].date)} tarihinde ${rows[0].remaining}, ${dm(last.date)} tarihinde ${last.remaining} kalan görev`);
    const move = (ev) => {
      const r = el.getBoundingClientRect();
      const vx = ((ev.clientX - r.left) / r.width) * W;
      const i = Math.max(0, Math.min(rows.length - 1, Math.round(((vx - m.l) / iw) * (rows.length - 1))));
      const d = rows[i];
      cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
      hov.setAttribute('cx', x(i)); hov.setAttribute('cy', y(d.remaining)); hov.setAttribute('visibility', 'visible');
      showTip(tip, wrap, el, W, H, x(i), y(d.remaining), [
        h('div', { class: 'viz-tip-h' }, formatDateTR(d.date)),
        h('div', {}, h('i', { class: 'sw' }), `Kalan: ${d.remaining} görev`),
        h('div', { class: 'muted' }, `Tamamlanan: ${d.done} · Toplam: ${d.total}`)]);
    };
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hov.setAttribute('visibility', 'hidden'); tip.hidden = true; });
    return wrap;
  }

  function weeklyChart(weeks) {
    const W = 760, H = 240, m = { l: 40, r: 16, t: 22, b: 34 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const ticks = niceTicks(Math.max(...weeks.map((w) => w.count)));
    const yMax = ticks.at(-1);
    const y = (v) => m.t + ih - (v / yMax) * ih;
    const band = iw / weeks.length;
    const barW = Math.min(24, band * 0.6);
    const el = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'viz', preserveAspectRatio: 'xMidYMid meet' });
    for (const t of ticks) el.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(t), y2: y(t), class: 'viz-grid' }), svg('text', { x: m.l - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'viz-axis' }, t));
    const every = Math.max(1, Math.ceil(weeks.length / 8));
    const max = Math.max(...weeks.map((w) => w.count));
    const bars = [];
    weeks.forEach((w, i) => {
      const cx = m.l + band * i + band / 2;
      const x0 = cx - barW / 2;
      const top = y(w.count);
      const r = Math.min(4, barW / 2, y(0) - top);
      const d = w.count ? `M${x0},${y(0)} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x0 + barW - r} Q${x0 + barW},${top} ${x0 + barW},${top + r} V${y(0)} Z` : '';
      const bar = svg('path', { d, class: 'viz-bar' });
      bars.push(bar);
      el.append(bar);
      if (i % every === 0) el.append(svg('text', { x: cx, y: H - 10, 'text-anchor': 'middle', class: 'viz-axis' }, dm(w.weekStart)));
      if (weeks.length <= 12 || w.count === max || i === weeks.length - 1) el.append(svg('text', { x: cx, y: top - 6, 'text-anchor': 'middle', class: 'viz-label' }, w.count));
    });
    el.append(svg('line', { x1: m.l, x2: W - m.r, y1: y(0), y2: y(0), class: 'viz-base' }));
    const { wrap, tip } = tooltipWrap(el, `Haftalık tamamlanan görev sayısı: toplam ${weeks.reduce((s, w) => s + w.count, 0)} görev, ${weeks.length} hafta`);
    weeks.forEach((w, i) => {
      const hit = svg('rect', { x: m.l + band * i, y: m.t, width: band, height: ih, fill: 'transparent' });
      hit.addEventListener('pointermove', () => {
        bars.forEach((b, j) => b.classList.toggle('dim', j !== i));
        const end = addDaysISO(w.weekStart, 6);
        showTip(tip, wrap, el, W, H, m.l + band * i + band / 2, y(w.count), [
          h('div', { class: 'viz-tip-h' }, `${dm(w.weekStart)} – ${dm(end)}`), h('div', {}, h('i', { class: 'sw' }), `${w.count} görev tamamlandı`)]);
      });
      hit.addEventListener('pointerleave', () => { bars.forEach((b) => b.classList.remove('dim')); tip.hidden = true; });
      el.append(hit);
    });
    return wrap;
  }

  async function renderReports(box, pid) {
    const today = todayISO();
    reportRange.to ||= today;
    reportRange.from ||= addDaysISO(today, -29);
    const body = h('div', {});
    const from = h('input', { type: 'date', value: reportRange.from, max: today, 'aria-label': 'Başlangıç' });
    const to = h('input', { type: 'date', value: reportRange.to, max: today, 'aria-label': 'Bitiş' });
    const preset = (n, label) => h('button', { class: 'btn sm', onclick: () => { reportRange.to = today; reportRange.from = addDaysISO(today, -(n - 1)); from.value = reportRange.from; to.value = reportRange.to; load(); } }, label);
    const apply = () => { reportRange.from = from.value; reportRange.to = to.value; load(); };
    from.addEventListener('change', apply);
    to.addEventListener('change', apply);
    box.replaceChildren(
      h('div', { class: 'row wrap', style: { marginBottom: '12px' } }, h('h3', { style: { margin: 0 } }, 'İlerleme raporları'), h('span', { class: 'spacer' }),
        preset(7, 'Son 7 gün'), preset(30, 'Son 30 gün'), preset(90, 'Son 90 gün'), h('span', { class: 'muted' }, 'Aralık:'), from, h('span', { class: 'muted' }, '–'), to),
      body);
    async function load() {
      body.replaceChildren(h('div', { class: 'loading' }, 'Yükleniyor…'));
      try {
        const r = await api('GET', `/api/projects/${pid}/reports?from=${reportRange.from}&to=${reportRange.to}`);
        const total = r.weekly.reduce((s, w) => s + w.count, 0);
        const avg = r.avgCompletion;
        const tableRows = (rows) => rows.map((cells) => h('tr', {}, cells.map((c) => h('td', {}, c))));
        body.replaceChildren(h('div', { class: 'reports-grid' },
          h('div', { class: 'rep-card wide' }, h('div', { class: 'rep-title' }, 'Kalan iş grafiği (burndown)'), h('div', { class: 'muted rep-sub' }, 'Her günün sonunda tamamlanmamış görev sayısı'),
            burndownChart(r.burndown),
            h('details', { class: 'viz-table' }, h('summary', {}, 'Tablo olarak göster'),
              h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Tarih', 'Kalan', 'Tamamlanan', 'Toplam'].map((x) => h('th', {}, x)))),
                h('tbody', {}, tableRows(r.burndown.map((d) => [formatDateTR(d.date), d.remaining, d.done, d.total])))))),
          h('div', { class: 'rep-card' }, h('div', { class: 'rep-title' }, 'Ortalama tamamlanma süresi'),
            h('div', { class: 'stat-tile' },
              h('div', { class: 'stat-value' }, avg.avgMs != null ? fmtLong(avg.avgMs) : '—'),
              h('div', { class: 'muted' }, avg.avgMs != null ? `${avg.samples} görev üzerinden · “Devam eden” sütununa girişten “Tamamlanan” sütununa girişe` : 'Seçilen aralıkta Devam Ediyor aşamasından geçip tamamlanan görev yok'),
              avg.excluded ? h('div', { class: 'hint', style: { marginTop: '8px' } }, `${avg.excluded} görev, Devam Ediyor aşamasından geçmeden tamamlandığı için hesaba katılmadı.`) : null)),
          h('div', { class: 'rep-card wide' }, h('div', { class: 'rep-title' }, 'Haftalık tamamlanan görev sayısı'), h('div', { class: 'muted rep-sub' }, `Toplam ${total} görev · haftalar Pazartesi günü başlar`),
            weeklyChart(r.weekly),
            h('details', { class: 'viz-table' }, h('summary', {}, 'Tablo olarak göster'),
              h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Hafta', 'Tamamlanan'].map((x) => h('th', {}, x)))),
                h('tbody', {}, tableRows(r.weekly.map((w) => [`${formatDateTR(w.weekStart)} – ${formatDateTR(addDaysISO(w.weekStart, 6))}`, w.count]))))))));
        if (r.to !== reportRange.to) { reportRange.to = r.to; to.value = r.to; }
      } catch (e) { body.replaceChildren(h('div', { class: 'err' }, e.message)); }
    }
    await load();
  }

  return { loadTimer, timerChip, cardBadges, attachmentsSection, timeSection, uploadMany, saveAsTemplate, openTemplateForm, renderTemplates, openColumnsEditor, renderHome, renderReports, fmtMin, parseDur };
}
