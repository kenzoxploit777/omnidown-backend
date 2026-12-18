// server.js - Backend API untuk OmniDown Video Downloader
// Cara menjalankan:
// 1. Pastikan Node.js & yt-dlp sudah terinstal di server/PC Anda
// 2. Jalankan: npm init -y && npm install express cors
// 3. Jalankan server: node server.js

const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Penyimpanan sementara status pesanan (gunakan database seperti MongoDB/MySQL di produksi)
const orders = new Map();
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'rahasia_webhook_omnidown';

/**
 * Fungsi untuk menghitung CRC16-CCITT (standar wajib QRIS / EMVCo)
 * agar kode QR tidak ditolak oleh DANA, GoPay, OVO, atau M-Banking.
 */
function calculateCRC16(str) {
    let crc = 0xFFFF;
    for (let i = 0; i < str.length; i++) {
        crc ^= str.charCodeAt(i) << 8;
        for (let j = 0; j < 8; j++) {
            if ((crc & 0x8000) !== 0) {
                crc = (crc << 1) ^ 0x1021;
            } else {
                crc <<= 1;
            }
        }
    }
    return (crc & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

/**
 * Mengubah string QRIS Statis menjadi QRIS Dinamis dengan nominal tertentu.
 * Ganti STATIC_QRIS_BASE dengan hasil scan teks dari gambar QRIS asli Anda
 * (yang diawali "000201010211..." dan diakhiri "6304XXXX").
 */
const STATIC_QRIS_BASE = process.env.STATIC_QRIS || '00020101021126570011ID.DANA.WWW011893600915302415169402090241516940303UMI51440014ID.CO.QRIS.WWW0215ID10265108208180303UMI5204737253033605802ID5911Kenzo Store6011Kab. Malang6105353756304CF08';

function generateDynamicQRIS(baseQris, amount) {
    // Hapus 4 karakter CRC16 lama di bagian paling akhir
    let qris = baseQris.trim().slice(0, -4);
    // Ubah tag 010211 (statis) menjadi 010212 (dinamis)
    qris = qris.replace('010211', '010212');

    // Sisipkan nominal transaksi (Tag 54) sebelum kode negara "5802ID"
    const amountStr = String(amount);
    const amountTag = `54${String(amountStr.length).padStart(2, '0')}${amountStr}`;
    const countryIdx = qris.indexOf('5802ID');
    if (countryIdx !== -1) {
        qris = qris.slice(0, countryIdx) + amountTag + qris.slice(countryIdx);
    }

    // Pastikan tag CRC "6304" ada di akhir, lalu hitung CRC16 baru
    if (!qris.endsWith('6304')) {
        qris += '6304';
    }
    const crc = calculateCRC16(qris);
    return qris + crc;
}

/**
 * Endpoint untuk membuat QRIS Dinamis sesuai harga paket
 * Contoh: /api/qris?amount=15000
 */
app.get('/api/qris', (req, res) => {
    const amount = parseInt(req.query.amount, 10);
    if (!amount || amount <= 0) {
        return res.status(400).json({ error: 'Nominal tidak valid.' });
    }
    if (!STATIC_QRIS_BASE) {
        return res.status(500).json({
            error: 'STATIC_QRIS belum diisi di server.js. Scan gambar QRIS asli Anda menjadi teks terlebih dahulu.'
        });
    }

    const dynamicPayload = generateDynamicQRIS(STATIC_QRIS_BASE, amount);
    res.json({ amount, payload: dynamicPayload });
});

/**
 * 1. Membuat pesanan baru & QRIS Dinamis 1x pakai
 */
app.post('/api/orders', (req, res) => {
    const { planName, amount, email } = req.body;
    const numericAmount = parseInt(amount, 10);
    if (!numericAmount || numericAmount <= 0) {
        return res.status(400).json({ error: 'Nominal tidak valid.' });
    }

    const ref = 'QR-' + Math.random().toString(36).substring(2, 8).toUpperCase();
    const payload = generateDynamicQRIS(STATIC_QRIS_BASE, numericAmount);
    const expiresAt = Date.now() + 5 * 60 * 1000; // 5 menit

    const order = { ref, planName, amount: numericAmount, email, status: 'PENDING', expiresAt };
    orders.set(ref, order);

    res.json({ ...order, payload });
});

/**
 * 2. Endpoint Polling untuk mengecek status pembayaran secara otomatis dari aplikasi
 */
app.get('/api/orders/:ref/status', (req, res) => {
    const order = orders.get(req.params.ref);
    if (!order) {
        return res.status(404).json({ error: 'Pesanan tidak ditemukan.' });
    }
    if (order.status === 'PENDING' && Date.now() > order.expiresAt) {
        order.status = 'EXPIRED';
    }
    res.json({ ref: order.ref, status: order.status, planName: order.planName, amount: order.amount });
});

/**
 * 3. Webhook Receiver (Callback dari Payment Gateway: Midtrans / Tripay / Xendit / Duitku)
 * Atur URL webhook di dashboard payment gateway Anda ke: https://api.domainanda.com/api/webhook/payment
 */
app.post('/api/webhook/payment', (req, res) => {
    const incomingSecret = req.headers['x-webhook-secret'];
    if (incomingSecret !== WEBHOOK_SECRET) {
        return res.status(401).json({ error: 'Unauthorized webhook signature.' });
    }

    const { ref, status } = req.body;
    const order = orders.get(ref);
    if (!order) {
        return res.status(404).json({ error: 'Order tidak ditemukan.' });
    }

    if (status === 'PAID' || status === 'SETTLED' || status === 'SUCCESS') {
        order.status = 'PAID';
        console.log(`[WEBHOOK] Pesanan ${ref} (${order.email}) otomatis terverifikasi LUNAS!`);
    }

    res.json({ received: true, ref, status: order.status });
});

/**
 * Endpoint untuk mengunduh video/audio asli dan mengirimkannya
 * sebagai file attachment agar otomatis tersimpan ke Downloads / Galeri HP.
 * Contoh URL: /api/download?url=https://...&format=mp4
 */
app.get('/api/download', (req, res) => {
    const videoUrl = req.query.url;
    const format = req.query.format === 'mp3' ? 'mp3' : 'mp4';

    // Validasi sederhana URL
    if (!videoUrl || (!videoUrl.startsWith('http://') && !videoUrl.startsWith('https://'))) {
        return res.status(400).json({ error: 'URL video tidak valid.' });
    }

    const fileName = `OmniDown_${Date.now()}.${format}`;

    // Header ini memaksa browser HP menyimpan file ke folder Download / Galeri
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', format === 'mp3' ? 'audio/mpeg' : 'video/mp4');

    // Argumen untuk yt-dlp (streaming langsung ke response tanpa menumpuk file di server)
    const args = format === 'mp3'
        ? ['-x', '--audio-format', 'mp3', '-o', '-', videoUrl]
        : ['-f', 'best[ext=mp4]/best', '-o', '-', videoUrl];

    try {
        const ytDlp = spawn('yt-dlp', args);

        // Alirkan data video langsung ke perangkat pengguna
        ytDlp.stdout.pipe(res);

        ytDlp.stderr.on('data', (data) => {
            console.error(`yt-dlp log: ${data}`);
        });

        ytDlp.on('error', (err) => {
            console.error('Gagal menjalankan yt-dlp:', err);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Server belum memiliki yt-dlp atau gagal memproses video.' });
            }
        });

        ytDlp.on('close', (code) => {
            if (code !== 0 && !res.headersSent) {
                res.status(500).json({ error: 'Gagal mengunduh video dari platform sumber.' });
            }
        });

        // Hentikan proses jika pengguna membatalkan unduhan di tengah jalan
        req.on('close', () => {
            ytDlp.kill('SIGKILL');
        });
    } catch (error) {
        console.error('Server error:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Terjadi kesalahan internal server.' });
        }
    }
});

// Health check endpoint
app.get('/api/status', (req, res) => {
    res.json({ status: 'ok', message: 'OmniDown Backend berjalan normal!' });
});

app.listen(PORT, () => {
    console.log(`OmniDown Backend berjalan di http://localhost:${PORT}`);
});