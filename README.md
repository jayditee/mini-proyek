# mini-proyek

## GitHub Actions

- Workflow `Monitor Monacolisa` mengambil data setiap 15 menit dengan Node.js 24 LTS,
  memperbarui `riwayat-monitoring.json`, lalu commit dan push.
- Workflow `Deploy GitHub Pages` menampilkan `index.html` dan JSON tersebut sebagai
  situs statis.
- Workflow menggunakan API bawaan Node.js tanpa npm dependency.

Tambahkan tiga repository secret berikut di **Settings > Secrets and variables >
Actions**:

- `MONACOLISA_APIKEY`
- `TELEGRAM_BOT_TOKEN`
- `CHAT_ID`
