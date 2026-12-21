const fs = require('fs');
const path = require('path');
const http = require('http');

const HISTORY_FILE = path.join(__dirname, 'riwayat-monitoring.json');

// ================= 1. KONFIGURASI TELEGRAM =================
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;

// ================= 2. KONFIGURASI ENDPOINT API =================
const MONACOLISA_APIKEY = process.env.MONACOLISA_APIKEY;
const BASE_API_URL = 'https://monacolisa.fulindo.co.id/api/energy';
const RUN_ONCE = process.argv.includes('--once');

// Toleransi waktu mati 17 menit (15 menit siklus normal + 2 menit toleransi keterlambatan)
const BATAS_WAKTU_MATI = 17 * 60 * 1000;

// Interval pengecekan & update dashboard setiap 15 menit
const INTERVAL_CEK = 15 * 60 * 1000;

let peringatanTerkirim = false;

function cekTeganganTerdeteksi(voltageObj) {
  if (!voltageObj || typeof voltageObj !== 'object') return false;
  const r = Number(voltageObj.a);
  const s = Number(voltageObj.b);
  const t = Number(voltageObj.c);

  if ([r, s, t].some(v => Number.isNaN(v) || v <= 0)) {
    return false;
  }
  return true;
}

function hitungRerata3Fasa(voltageObj) {
  if (!voltageObj || typeof voltageObj !== 'object') return 0;
  const r = Number(voltageObj.a) || 0;
  const s = Number(voltageObj.b) || 0;
  const t = Number(voltageObj.c) || 0;
  return Number(((r + s + t) / 3).toFixed(2));
}

function muatRiwayatDariDisk() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const raw = fs.readFileSync(HISTORY_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.riwayat)) {
        parsed.riwayat = parsed.riwayat.map(item => {
          if (item.teganganRst) {
            item.tegangan = hitungRerata3Fasa(item.teganganRst);
            delete item.teganganRst;
          }
          return item;
        });
        if (parsed.teganganRst) {
          parsed.tegangan = hitungRerata3Fasa(parsed.teganganRst);
          delete parsed.teganganRst;
        }
        return parsed;
      }
    }
  } catch (err) {
    console.error('Gagal membaca riwayat-monitoring.json:', err.message);
  }
  return {
    statusApi: 'Menunggu pengecekan...',
    isAman: true,
    updateTerakhir: '-',
    tegangan: 0,
    meterId: '-',
    waktuCek: '-',
    riwayat: []
  };
}

let monitoringData = muatRiwayatDariDisk();

function simpanRiwayatKeDisk() {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(monitoringData, null, 2), 'utf8');
  } catch (err) {
    console.error('Gagal menyimpan riwayat-monitoring.json:', err.message);
  }
}

function parseTimestampAPI(tsString) {
  const tahun = tsString.substring(0, 4);
  const bulan = tsString.substring(4, 6);
  const tanggal = tsString.substring(6, 8);
  const jam = tsString.substring(8, 10);
  const menit = tsString.substring(10, 12);
  const detik = tsString.substring(12, 14);

  return new Date(`${tahun}-${bulan}-${tanggal}T${jam}:${menit}:${detik}+07:00`).getTime();
}

function formatJamWIB(timestampMs) {
  return new Date(timestampMs).toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function isiRiwayatAwalDariAPI(daftarData) {
  if (monitoringData.riwayat.length > 0 || !Array.isArray(daftarData) || daftarData.length <= 1) {
    return;
  }

  const sampelLama = daftarData.slice(1, 10).reverse();
  const riwayatAwal = sampelLama.map(item => {
    const tsMs = parseTimestampAPI(item.timestamp);
    const vObj = item.measurement?.voltage_v;
    const terdeteksi = cekTeganganTerdeteksi(vObj);
    const rerataVolt = terdeteksi ? hitungRerata3Fasa(vObj) : 0;

    return {
      waktu: formatJamWIB(tsMs),
      statusApi: terdeteksi ? 'Data historis API' : 'Tegangan tidak terdeteksi',
      isAman: terdeteksi,
      updateTerakhir: 'Tercatat di server',
      tegangan: rerataVolt,
      meterId: item.meter_id || '-'
    };
  });

  monitoringData.riwayat = riwayatAwal.reverse();
}

function updateDashboard(statusApi, isAman, updateTerakhir, teganganRerata, meterId = '-') {
  const waktuSekarang = formatJamWIB(Date.now());
  const volt = Number(teganganRerata) || 0;

  monitoringData = {
    statusApi,
    isAman,
    updateTerakhir,
    tegangan: volt,
    meterId,
    waktuCek: waktuSekarang,
    riwayat: [
      {
        waktu: waktuSekarang,
        statusApi,
        isAman,
        updateTerakhir,
        tegangan: volt,
        meterId
      },
      ...monitoringData.riwayat.slice(0, 23)
    ]
  };

  simpanRiwayatKeDisk();
}

async function kirimTelegram(pesan) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: CHAT_ID, text: pesan })
  });
  const detail = await response.text();

  if (!response.ok) {
    throw new Error(`Telegram API ${response.status}: ${detail}`);
  }

  let payload;
  try {
    payload = JSON.parse(detail);
  } catch {
    throw new Error(`Telegram API mengirim respons tidak valid: ${detail}`);
  }

  if (!payload.ok) {
    throw new Error(`Telegram API menolak pesan: ${detail}`);
  }

  console.log('Pesan Telegram berhasil dikirim.');
}

async function cekDataDashboard() {
  try {
    const hariIni = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const url = new URL(BASE_API_URL);
    url.searchParams.set('api_key', MONACOLISA_APIKEY);
    url.searchParams.set('device_imei', '860987054243453');
    url.searchParams.set('page', '1');
    url.searchParams.set('limit', '25');
    url.searchParams.set('tanggal', hariIni);

    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Monacolisa API ${response.status}: ${await response.text()}`);
    }

    const payload = await response.json();
    const daftarData = payload.data;

    if (!daftarData || daftarData.length === 0) {
      console.log(`⚠️ Belum ada data masuk untuk tanggal ${hariIni}.`);
      updateDashboard(`Belum ada data (${hariIni})`, false, '-', 0);
      return;
    }

    isiRiwayatAwalDariAPI(daftarData);

    const dataTerbaru = daftarData[0];
    const waktuTerakhirUpdate = parseTimestampAPI(dataTerbaru.timestamp);
    const waktuSekarang = new Date().getTime();
    const selisihWaktu = waktuSekarang - waktuTerakhirUpdate;

    const menitLalu = Math.floor(selisihWaktu / 60000);
    const tegangan = dataTerbaru.measurement?.voltage_v;
    const teganganTerdeteksi = cekTeganganTerdeteksi(tegangan);
    const teganganRerata = teganganTerdeteksi ? hitungRerata3Fasa(tegangan) : 0;

    // 1. Cek jika tegangan tidak terdeteksi (0V / null / hilang) -> MATI
    if (!teganganTerdeteksi) {
      console.log(`🚨 Tegangan tidak terdeteksi! Perangkat terindikasi MATI.`);
      updateDashboard(
        'Tegangan tidak terdeteksi (Mati)',
        false,
        `${menitLalu} menit lalu`,
        0,
        dataTerbaru.meter_id
      );

      if (!peringatanTerkirim) {
        const rVal = tegangan?.a ?? 'Tidak terbaca';
        const sVal = tegangan?.b ?? 'Tidak terbaca';
        const tVal = tegangan?.c ?? 'Tidak terbaca';

        const pesanMati =
          `🚨 *PERINGATAN SISTEM PROTEKSI LAPIS KEDUA*\n\n` +
          `*Tegangan Listrik Tidak Terdeteksi (SISTEM MATI)*\n\n` +
          `Sistem pemantauan mendeteksi bahwa pembacaan tegangan listrik pada Depo Sampah UNESA bernilai 0 V atau tidak terdeteksi.\n\n` +
          `📍 *Lokasi:* Depo Sampah UNESA\n` +
          `🆔 *Meter ID:* \`${dataTerbaru.meter_id}\`\n` +
          `⏱️ *Pembaruan Terakhir:* ${menitLalu} menit yang lalu\n` +
          `⚡ *Pembacaan Tegangan (R/S/T):*\n` +
          `${rVal} V / ${sVal} V / ${tVal} V\n\n` +
          `⚠️ *Status Sistem:* MATI (Tegangan tidak terdeteksi)\n` +
          `*Tindakan yang Disarankan:*\n` +
          `Segera periksa suplai daya listrik, MCB panel, dan kondisi sensor meter di lokasi.`;

        await kirimTelegram(pesanMati);
        peringatanTerkirim = true;
      }
      return;
    }

    // 2. Cek jika pembaruan data berhenti lebih dari 17 menit -> MATI / OFFLINE
    if (selisihWaktu > BATAS_WAKTU_MATI) {
      console.log(`🚨 Indikasi gangguan! Data terakhir masuk ${menitLalu} menit lalu.`);
      updateDashboard(
        'Perangkat mati / offline (> 17 menit)',
        false,
        `${menitLalu} menit lalu`,
        teganganRerata,
        dataTerbaru.meter_id
      );

      if (!peringatanTerkirim) {
        const pesanDarurat =
          `🚨 *PERINGATAN SISTEM PROTEKSI LAPIS KEDUA*\n\n` +
          `*Indikasi Sistem Mati / Gangguan Komunikasi IoT*\n\n` +
          `Sistem pemantauan mendeteksi bahwa data telemetri Depo Sampah UNESA tidak mengalami pembaruan lebih dari 17 menit.\n\n` +
          `📍 *Lokasi:* Depo Sampah UNESA\n` +
          `🆔 *Meter ID:* \`${dataTerbaru.meter_id}\`\n` +
          `⏱️ *Pembaruan Terakhir:* ${menitLalu} menit yang lalu\n` +
          `⚡ *Tegangan Terakhir (R/S/T):*\n` +
          `${tegangan.a} V / ${tegangan.b} V / ${tegangan.c} V\n\n` +
          `⚠️ *Status Sistem:* Data terhenti / perangkat mati\n` +
          `*Tindakan yang Disarankan:*\n` +
          `Mohon periksa kelistrikan perangkat, konektivitas jaringan, dan status layanan API.`;

        await kirimTelegram(pesanDarurat);
        peringatanTerkirim = true;
      }
      return;
    }

    // 3. Kondisi Normal
    console.log(`[Cek Rutin 15 Menit] Status API aman | Update terakhir: ${menitLalu} menit lalu | Tegangan rerata: ${teganganRerata}V`);
    updateDashboard(
      'Status API aman',
      true,
      `${menitLalu} menit lalu`,
      teganganRerata,
      dataTerbaru.meter_id
    );

    if (peringatanTerkirim) {
      const pesanPemulihan =
        `✅ *INFO SISTEM PROTEKSI LAPIS KEDUA*\n\n` +
        `*Sistem & Tegangan Listrik Berhasil Dipulihkan*\n\n` +
        `Aliran data telemetri dan pembacaan tegangan dari Depo Sampah UNESA telah kembali normal.\n\n` +
        `📍 *Lokasi:* Depo Sampah UNESA\n` +
        `🆔 *Meter ID:* \`${dataTerbaru.meter_id}\`\n` +
        `⚡ *Tegangan Rerata:* ${teganganRerata} V\n` +
        `📡 *Status Koneksi:* Terhubung`;

      await kirimTelegram(pesanPemulihan);
      peringatanTerkirim = false;
    }
  } catch (error) {
    console.error('❌ Gagal memantau endpoint API:', error.message);
    updateDashboard('Gagal memantau endpoint API', false, '-', 0);
    if (RUN_ONCE) {
      throw error;
    }
  }
}

async function jalankanSekali() {
  if (!MONACOLISA_APIKEY || !BOT_TOKEN || !CHAT_ID) {
    throw new Error('Secret MONACOLISA_APIKEY, TELEGRAM_BOT_TOKEN, dan CHAT_ID wajib tersedia.');
  }

  await kirimTelegram(
    '🖥️ Pengecekan sistem pemantauan aktif.\nSkrip Node.js sedang mengambil data telemetri Monacolisa.'
  );
  await cekDataDashboard();
}

if (RUN_ONCE) {
  jalankanSekali().catch(error => {
    console.error('Pengecekan sekali gagal:', error.message);
    process.exitCode = 1;
  });
} else {
  console.log('=== SISTEM PEMANTAUAN BACKEND NODE.JS AKTIF ===');
  console.log('Menjalankan pengecekan setiap 15 menit. Tekan Ctrl+C untuk berhenti.');

  kirimTelegram('🖥️ *Sistem Pemantauan (Lapis Kedua) Aktif*\nSkrip Node.js memulai pemantauan endpoint API telemetri Depo Sampah UNESA setiap 15 menit.');

  cekDataDashboard();
  setInterval(cekDataDashboard, INTERVAL_CEK);

  // ================= 3. SERVER DASHBOARD WEB =================
  const PORT = 3000;

  const server = http.createServer((req, res) => {
    const urlPath = req.url.split('?')[0];

    if (urlPath === '/api/data') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(monitoringData));
      return;
    }

    if (urlPath === '/logo-ussc.png') {
      const kandidatLogo = [
        path.join(__dirname, 'logo-ussc.png'),
        path.join(__dirname, '91c8ea84-6568-48b8-ac39-ceb90e357a04_removalai_preview.png')
      ];
      const logoDitemukan = kandidatLogo.find(p => fs.existsSync(p));

      if (!logoDitemukan) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('File logo USSC tidak ditemukan.');
        return;
      }

      fs.readFile(logoDitemukan, (err, imgBuffer) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Gagal membaca file logo.');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400'
        });
        res.end(imgBuffer);
      });
      return;
    }

    const filePath = path.join(__dirname, 'index.html');
    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('File index.html tidak ditemukan.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Dashboard Web aktif di http://localhost:${PORT}`);
  });
}
