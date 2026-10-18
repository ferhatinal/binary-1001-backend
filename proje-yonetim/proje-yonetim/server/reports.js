// FR-19 ilerleme raporları — saf fonksiyonlar (veritabanından bağımsız, birim testle doğrulanır).
// Girdi: task_events satırları  { task_id, type: 'created'|'moved'|'deleted', to_kind, at(ms), id }
import { addDays, localISO } from '../shared/parser.js';

const parts = (iso) => iso.split('-').map(Number);
export const startOfDay = (iso) => {
  const [y, m, d] = parts(iso);
  return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
};
export const endOfDay = (iso) => {
  const [y, m, d] = parts(iso);
  return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
};

export function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Haftanın Pazartesi gününü (YYYY-AA-GG) döndürür. */
export function weekStart(iso) {
  const [y, m, d] = parts(iso);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7));
  return localISO(dt);
}

function groupByTask(events) {
  const map = new Map();
  for (const e of events) {
    if (!map.has(e.task_id)) map.set(e.task_id, []);
    map.get(e.task_id).push(e);
  }
  for (const list of map.values()) list.sort((a, b) => a.at - b.at || (a.id ?? 0) - (b.id ?? 0));
  return map;
}

/**
 * Burndown: seçilen aralıktaki her günün sonunda kalan (tamamlanmamış) görev sayısı.
 * total = o gün var olan toplam görev, remaining = bunlardan "Tamamlandı" türünde olmayanlar.
 */
export function computeBurndown(events, from, to) {
  const byTask = groupByTask(events);
  const days = daysBetween(from, to);
  const ends = days.map(endOfDay);
  const result = days.map((date) => ({ date, remaining: 0, done: 0, total: 0 }));
  for (const list of byTask.values()) {
    let i = 0; // son uygulanan olay indeksi + 1
    let state = null; // null = yok, aksi halde tür
    for (let di = 0; di < days.length; di++) {
      while (i < list.length && list[i].at <= ends[di]) {
        const e = list[i++];
        state = e.type === 'deleted' ? null : e.to_kind ?? state;
      }
      if (state != null) {
        result[di].total++;
        if (state === 'done') result[di].done++;
        else result[di].remaining++;
      }
    }
  }
  return result;
}

/**
 * Her görev için "tamamlandı" geçişlerini bulur (tamamlanmamış bir türden "done" türüne geçiş).
 * Aralık içindeki her geçiş için { taskId, at, progressAt } döndürür; progressAt, görevin en son
 * "Devam Ediyor" türüne girdiği an ya da null (hiç devam etmeden tamamlandıysa).
 */
export function completionTransitions(events, from, to) {
  const lo = startOfDay(from);
  const hi = endOfDay(to);
  const out = [];
  for (const [taskId, list] of groupByTask(events)) {
    let kind = null;
    let progressAt = null;
    for (const e of list) {
      if (e.type === 'deleted') {
        kind = null;
        progressAt = null;
        continue;
      }
      const next = e.to_kind ?? kind;
      if (e.type === 'moved') {
        if (next === 'progress' && kind !== 'progress') progressAt = e.at;
        if (next === 'done' && kind !== 'done') {
          if (e.at >= lo && e.at <= hi) out.push({ taskId, at: e.at, progressAt });
          progressAt = null;
        }
      }
      kind = next;
    }
  }
  return out;
}

/** Haftalık tamamlanan görev sayısı (Pazartesi başlangıçlı; aynı hafta içinde bir görev bir kez sayılır). */
export function weeklyCompleted(events, from, to) {
  const weeks = new Map();
  for (let d = weekStart(from); d <= weekStart(to); d = addDays(d, 7)) weeks.set(d, new Set());
  for (const t of completionTransitions(events, from, to)) {
    const w = weekStart(localISO(new Date(t.at)));
    if (weeks.has(w)) weeks.get(w).add(t.taskId);
  }
  return [...weeks].map(([start, set]) => ({ weekStart: start, count: set.size }));
}

/**
 * Ortalama tamamlanma süresi: "Devam Ediyor" türüne girişten "Tamamlandı" türüne girişe kadar geçen süre.
 * Devam Ediyor'dan geçmeden tamamlanan görevler ortalamaya katılmaz (excluded olarak bildirilir).
 */
export function avgCompletion(events, from, to) {
  const all = completionTransitions(events, from, to);
  const timed = all.filter((t) => t.progressAt != null);
  const sum = timed.reduce((s, t) => s + (t.at - t.progressAt), 0);
  return {
    samples: timed.length,
    excluded: all.length - timed.length,
    avgMs: timed.length ? Math.round(sum / timed.length) : null,
  };
}
