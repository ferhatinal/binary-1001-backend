import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBurndown, weeklyCompleted, avgCompletion, weekStart, daysBetween } from '../server/reports.js';

// Yerel saatle zaman damgası: at('2026-10-03', 10) → 3 Ekim 10:00
const at = (iso, h = 12) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, h).getTime();
};
let seq = 0;
const ev = (task_id, type, to_kind, when) => ({ id: ++seq, task_id, type, to_kind, at: when });

// t1: yapılacak → devam (10-02) → tamamlandı (10-03)
// t2: 10-02'de açıldı, 10-04'te silindi
// t3: 10-03'te açıldı, devam (10-03 12:00), tamamlandı (10-05 12:00)
// t4: 10-04'te açıldı, doğrudan tamamlandı (devam etmeden)
const events = [
  ev(1, 'created', 'todo', at('2026-10-01', 10)),
  ev(1, 'moved', 'progress', at('2026-10-02', 10)),
  ev(1, 'moved', 'done', at('2026-10-03', 10)),
  ev(2, 'created', 'todo', at('2026-10-02', 9)),
  ev(2, 'deleted', null, at('2026-10-04', 9)),
  ev(3, 'created', 'todo', at('2026-10-03', 9)),
  ev(3, 'moved', 'progress', at('2026-10-03', 12)),
  ev(3, 'moved', 'done', at('2026-10-05', 12)),
  ev(4, 'created', 'todo', at('2026-10-04', 10)),
  ev(4, 'moved', 'done', at('2026-10-04', 11)),
];

test('FR-19 burndown: seçilen aralıkta her günün sonunda kalan görev sayısı', () => {
  const b = computeBurndown(events, '2026-09-30', '2026-10-05');
  assert.deepEqual(
    b.map((d) => [d.date, d.remaining, d.done, d.total]),
    [
      ['2026-09-30', 0, 0, 0], // henüz görev yok
      ['2026-10-01', 1, 0, 1], // t1
      ['2026-10-02', 2, 0, 2], // t1 (devam), t2
      ['2026-10-03', 2, 1, 3], // t1 tamam; t2, t3 açık
      ['2026-10-04', 1, 2, 3], // t2 silindi → t3 açık; t1, t4 tamam
      ['2026-10-05', 0, 3, 3], // t3 de tamamlandı
    ]
  );
});

test('burndown: aralık geçmişte başlarsa önceki olaylar durumu belirler', () => {
  const b = computeBurndown(events, '2026-10-04', '2026-10-04');
  assert.deepEqual([b[0].remaining, b[0].done], [1, 2]);
});

test('weekStart: hafta Pazartesi başlar', () => {
  assert.equal(weekStart('2026-10-05'), '2026-10-05'); // Pazartesi
  assert.equal(weekStart('2026-10-04'), '2026-09-28'); // Pazar → önceki Pazartesi
  assert.equal(weekStart('2026-10-17'), '2026-10-12'); // Cumartesi
  assert.equal(daysBetween('2026-10-01', '2026-10-03').length, 3);
});

test('FR-19 haftalık tamamlanan görev sayısı', () => {
  const w = weeklyCompleted(events, '2026-09-28', '2026-10-11');
  // 28 Eyl haftası: t1 (10-03), t4 (10-04); 5 Eki haftası: t3 (10-05); 12 Eki haftası yok
  assert.deepEqual(w, [
    { weekStart: '2026-09-28', count: 2 },
    { weekStart: '2026-10-05', count: 1 },
  ]);
});

test('haftalık: aralık dışı tamamlamalar sayılmaz; aynı hafta tekrar tamamlama bir kez sayılır', () => {
  const e = [
    ev(10, 'created', 'todo', at('2026-10-05', 9)),
    ev(10, 'moved', 'done', at('2026-10-05', 10)),
    ev(10, 'moved', 'progress', at('2026-10-06', 10)), // yeniden açıldı
    ev(10, 'moved', 'done', at('2026-10-07', 10)), // aynı hafta tekrar tamamlandı
    ev(10, 'moved', 'progress', at('2026-10-14', 10)),
    ev(10, 'moved', 'done', at('2026-10-15', 10)), // sonraki hafta
  ];
  assert.deepEqual(weeklyCompleted(e, '2026-10-05', '2026-10-18'), [
    { weekStart: '2026-10-05', count: 1 },
    { weekStart: '2026-10-12', count: 1 },
  ]);
  assert.deepEqual(weeklyCompleted(e, '2026-10-12', '2026-10-18'), [{ weekStart: '2026-10-12', count: 1 }]);
});

test('FR-19 ortalama tamamlanma süresi: Devam Ediyor girişinden Tamamlandı girişine', () => {
  const a = avgCompletion(events, '2026-10-01', '2026-10-31');
  // t1: 10-02 10:00 → 10-03 10:00 = 24 sa; t3: 10-03 12:00 → 10-05 12:00 = 48 sa → ort. 36 sa
  assert.equal(a.samples, 2);
  assert.equal(a.avgMs, 36 * 3600 * 1000);
  assert.equal(a.excluded, 1); // t4 devam etmeden tamamlandı
});

test('ortalama: veri yoksa null; yeniden açılıp tamamlanan görev için son devam girişi kullanılır', () => {
  assert.deepEqual(avgCompletion([], '2026-10-01', '2026-10-31'), { samples: 0, excluded: 0, avgMs: null });
  const e = [
    ev(20, 'created', 'todo', at('2026-10-01', 9)),
    ev(20, 'moved', 'progress', at('2026-10-01', 10)),
    ev(20, 'moved', 'done', at('2026-10-01', 12)), // 2 sa
    ev(20, 'moved', 'progress', at('2026-10-02', 10)),
    ev(20, 'moved', 'done', at('2026-10-02', 14)), // 4 sa
  ];
  const a = avgCompletion(e, '2026-10-01', '2026-10-02');
  assert.equal(a.samples, 2);
  assert.equal(a.avgMs, 3 * 3600 * 1000);
  // yalnızca ikinci gün seçilirse tek örnek
  assert.equal(avgCompletion(e, '2026-10-02', '2026-10-02').avgMs, 4 * 3600 * 1000);
});
