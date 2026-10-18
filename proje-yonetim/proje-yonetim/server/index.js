process.env.TZ ||= 'Europe/Istanbul';

import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3000;
const dbPath = process.env.DB_PATH || 'data/app.db';
const { server } = createApp({ dbPath });

server.listen(port, () => {
  console.log(`Proje Yönetim Uygulaması çalışıyor → http://localhost:${port}`);
  console.log(`Veritabanı: ${dbPath}`);
});
