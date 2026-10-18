# Proje Yönetim Uygulaması — Faz 1 + Faz 2

Yazılım Gereksinim Raporu'ndaki **12 "Must"** (FR-01…06, 10, 12…16) ve **6 "Should"** gereksinim (FR-07, 08, 11, 17, 18, 19)
ile 7 fonksiyonel olmayan gereksinimin karşılığı çalışır durumda. Jira benzeri; iki özgünlük noktası: **Hızlı Komut Satırı** ve **Sorgu Dili**, aynı ayrıştırıcıyı paylaşır.

## Çalıştırma

Gerekli: **Node.js 22.13+** (başka bağımlılık yok; SQLite Node'un içinde).

```bash
npm start                # http://localhost:3000
npm run demo             # (isteğe bağlı) başka terminalde örnek veri yükler
npm test                 # 53 test: ayrıştırıcı, rapor hesapları, tüm API kabul kriterleri
```

**Faz 1'den yükseltme:** yeni sürümü ayrı klasöre açın, eski klasördeki `data` klasörünü yenisinin içine kopyalayın ve `npm start`
deyin. Veritabanı ilk açılışta kendiliğinden güncellenir; mevcut görevlerin tarihçesinden raporlar için olay kaydı üretilir.

Ortam değişkenleri: `PORT` (3000), `DB_PATH` (`data/app.db`), `TZ` (varsayılan Europe/Istanbul).
Veritabanı günlük olarak `data/backups/` altına yedeklenir (son 14 gün).

**İlk kayıt olan kullanıcı Yönetici olur.** Yetki matrisine göre proje oluşturma/silme yalnızca Yönetici'dedir;
diğer kullanıcılar proje içinde Proje Yöneticisi, Takım Üyesi veya İzleyici olarak eklenir.

## Neler var

| Gereksinim | Karşılık |
|---|---|
| FR-01 Kayıt/giriş | e-posta+şifre (scrypt hash), ≥8 karakter, tekrar eden e-posta engeli, genel hata mesajı |
| FR-02/03 Proje, roller | proje kodu (`WEB-12` numaralama), üye davet, rol atama, yetki matrisi **sunucuda** zorlanır (403), arayüzde gizlenir, rol değişikliği aktiviteye yazılır |
| FR-04 Görev kartı | yalnızca başlık zorunlu; gecikmiş görevler işaretli |
| FR-05 Etiketler | renkli, çoklu, tek tıkla filtre / filtreyi kaldır; renk yanında ad |
| FR-06 Hızlı komut | `Ctrl+K`; `@ #  ! ^ ~ /sablon:`; canlı önizleme, otomatik tamamlama, tanınmayan kullanıcı/etiket uyarısı |
| FR-10 Kanban | sürükle-bırak, SSE ile diğer kullanıcılara anında yansır |
| FR-12 Yorum | `@mention`, kendi yorumunu düzenle/sil, "(düzenlendi)" |
| FR-13 Bildirimler | atama, mention, izlenen görevde durum değişimi, 24 saat kala; okunmamış sayacı, tümünü okundu |
| FR-14 Aktivite | eski → yeni değer; **değiştirilemez** (güncelleme/silme API'si yok) |
| FR-15 Sorgu dili | `AND OR NOT ( ) = != > < >= <= ~ IN BOS ORDER BY ben() bugun()`, hata konumu gösterilir, kayıtlı sorgular |
| FR-16 Yönetici Panosu | ilerleme, durum, iş yükü, riskli görevler (atanan/tarih satır içinde değiştirilebilir), öncelik, son 10 aktivite, etiket/kişi/tarih filtresi; her öğeye tıklayınca filtrelenmiş liste |

### Faz 2

| Gereksinim | Karşılık |
|---|---|
| FR-07 Dosya eki | görev penceresinde sürükle-bırak, dosya seçici veya `Ctrl+V` ile görsel yapıştırma; dosya başına ≤ 10 MB; png/jpeg/gif/webp küçük resim + büyütme, diğerleri (log, pdf…) yalnızca indirilir; yükleyen ve yönetici silebilir |
| FR-08 Şablonlar | hazır **Hata (Bug) Raporu** (ortam, yeniden üretme adımları*, beklenen/gerçekleşen*, ekran görüntüsü, log) + proje şablonları (görevden "Şablon olarak kaydet" veya Şablonlar sekmesi). `Ctrl+K` → `Başlık @kişi !yuksek /sablon:bug` yazınca form, komuttaki alanlar dolu olarak açılır |
| FR-11 Sütunlar | ⚙ Sütunlar: ekle, yeniden adlandır, sırala, sil (içindeki görevler başka sütuna taşınır). Sütun türü: Bekleyen / Devam eden / Ara aşama / Tamamlanan; en az 2 sütun ve 1 "Tamamlanan" sütunu kalmalı |
| FR-17 Ana sayfa | kişisel pano: bana atanan görevler, son tarihi yaklaşanlar, bildirimler, kayıtlı sorgular; panel ekle/kaldır/sırala, düzen kullanıcıya özel saklanır |
| FR-18 Zaman takibi | göreve sayaç (kullanıcı başına tek sayaç; ikincisi başlatılırsa sorar, üst çubukta çalışan sayaç görünür) veya elle süre (`1s30d`, `45d`, `2s`); harcanan/tahmini kartta ve pano iş yükünde, aşılınca uyarı |
| FR-19 Raporlar | Yönetici Panosu altında: burndown, haftalık tamamlanan görev sayısı, ortalama tamamlanma süresi; tarih aralığı seçilir, her grafiğin tablo karşılığı vardır |

Faz 3 (alt görevler/bağımlılıklar, odak modu, sürüm yönetimi, Git/PR) henüz yok; FR-23 kapsam dışı.

## Faz 2 karar notları

- Raporlar için `task_events` tablosu tutulur (oluşturma, sütun türüne geçiş, silme). Faz 1 verisi ilk açılışta görev zaman damgalarından türetilir; bu yüzden eski görevlerin ara geçişleri bilinmez.
- Ortalama tamamlanma süresi: görevin son kez "Devam eden" sütununa girişinden "Tamamlanan" sütununa girişine kadar. Devam eden aşamasından geçmeden tamamlanan görevler hesaba katılmaz, kaç tane olduğu raporda yazılır.
- Haftalar Pazartesi başlar; aynı hafta içinde birden çok kez tamamlanan görev o hafta bir kez sayılır. Burndown'da silinen görev kalan işten düşer.
- Yüklenen dosyalar diskte `data/uploads` altında rastgele adla durur; yalnızca görsel türleri sayfada gösterilir, SVG/HTML dahil diğerleri indirmeye zorlanır (güvenlik).
- Şablon adı harf/rakam/`_`/`-` olabilir, yalnızca rakamdan oluşamaz; `bug` ayrılmıştır. Yeni sütunlar ilk "Tamamlanan" sütunundan önce eklenir.
- Zaman kaydı en fazla 24 saat/kayıt; ileri tarihli kayıt girilemez.

## Karar notları (rapor net değildi)

- Son tarih, o günün sonu (23:59) kabul edilir; "24 saat kala" bildirimi son gün boyunca gelir.
- `^cuma` gibi gün adları **bir sonraki** o günü verir; yılsız `^12.10` geçmişte kalıyorsa komutta gelecek yıla alınır, sorguda alınmaz.
- Serbest metin: yalnızca sözcüklerden oluşan sorgu başlık/açıklama/numarada aranır (`giriş`). Alan adı olan bir sözcüğü (`durum`) metin olarak aramak için tırnak kullanın.
- Pano tarih filtresi **oluşturulma tarihine** göre çalışır.
- Çalışma ortamı: yalnızca masaüstü Türkçe web arayüzü (≥1280 px), Bölüm 7'deki kapsam dışı maddeler yapılmadı.

## Yapı

```
shared/parser.js   komut satırı + sorgu dili ayrıştırıcısı (sunucu ve tarayıcı ortak kullanır)
server/            db.js (şema), app.js (API, yetki, SSE), index.js
public/            tek sayfalık arayüz (bağımlılıksız, ES modülleri)
server/reports.js  burndown / haftalık / ortalama süre hesapları (saf fonksiyonlar)
public/phase2.js   Faz 2 arayüzü (ek, şablon, sütun, ana sayfa, zaman, grafikler)
test/              parser, reports, api, api2 testleri
```
