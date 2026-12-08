require('dotenv').config();
const mysql = require('mysql2/promise');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

// Cấu hình kết nối MySQL Database (hỗ trợ SSL cho TiDB Cloud, Aiven, Railway...)
const useSsl = process.env.DB_SSL === 'true' || process.env.DB_SSL === '1';
const sslConfig = useSsl
    ? {
        minVersion: 'TLSv1.2',
        rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true'
    }
    : undefined;

const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'cinema_db',
    port: Number(process.env.DB_PORT) || 3306,
    waitForConnections: true,
    connectionLimit: 15,
    queueLimit: 0,
    charset: 'utf8mb4',
    multipleStatements: true,
    decimalNumbers: true,
    ...(sslConfig ? { ssl: sslConfig } : {})
});

// Tự động kiểm tra và khởi tạo bảng MySQL nếu chưa có
async function ensureColumn(tableName, columnName, columnDef) {
    const [cols] = await pool.query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [tableName, columnName]
    );
    if (cols.length === 0) {
        await pool.query(`ALTER TABLE \`${tableName}\` ADD COLUMN ${columnDef}`);
        console.log(`✅ Đã tự động thêm cột ${tableName}.${columnName}`);
    }
}

async function ensureIndex(tableName, indexName, indexCols) {
    const [rows] = await pool.query(
        `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName]
    );
    if (rows.length === 0) {
        await pool.query(`CREATE INDEX \`${indexName}\` ON \`${tableName}\` (${indexCols})`);
        console.log(`✅ Đã tự động thêm chỉ mục ${indexName} trên ${tableName}(${indexCols})`);
    }
}

async function dropIndexIfExists(tableName, indexName) {
    const [rows] = await pool.query(
        `SELECT INDEX_NAME FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName]
    );
    if (rows.length > 0) {
        await pool.query(`ALTER TABLE \`${tableName}\` DROP INDEX \`${indexName}\``);
        console.log(`✅ Đã tự động gỡ chỉ mục cũ ${indexName} trên ${tableName} để cho phép đặt lại ghế sau khi hủy đơn`);
    }
}

async function seedDefaultPaymentSettings() {
    const defaults = [
        ['payment_mbbank_enabled', '1', 'Bật thanh toán chuyển khoản VietQR Ngân hàng'],
        ['payment_bank_code', 'MB', 'Mã ngân hàng nhận VietQR (VD: MB, VCB, TCB, BIDV, ACB)'],
        ['payment_bank_name', 'Ngân hàng TMCP Quân đội (MBBank)', 'Tên đầy đủ ngân hàng nhận tiền'],
        ['payment_bank_account', '033320012005', 'Số tài khoản ngân hàng nhận tiền'],
        ['payment_bank_owner', 'NGUYEN MANH QUYET', 'Chủ tài khoản ngân hàng'],
        ['payment_vnpay_enabled', '1', 'Bật cổng thanh toán VNPAY'],
        ['payment_vnpay_tmn', 'CINESTARVN01', 'Mã Terminal VNPAY (TMN Code)'],
        ['payment_vnpay_hash_secret', '', 'Chuỗi bí mật VNPAY HashSecret (HMAC-SHA512)'],
        ['payment_vnpay_url', 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html', 'URL cổng thanh toán VNPAY Sandbox / Production'],
        ['payment_momo_enabled', '1', 'Bật ví điện tử MoMo'],
        ['payment_momo_phone', '033320012005', 'Số điện thoại ví MoMo nhận tiền'],
        ['payment_momo_owner', 'NGUYEN MANH QUYET', 'Tên chủ ví MoMo'],
        ['payment_card_enabled', '1', 'Bật thanh toán thẻ ATM / Visa / MasterCard'],
        ['payment_cash_enabled', '1', 'Bật thanh toán tiền mặt tại quầy'],
        ['payment_cash_note', 'Vui lòng đến quầy vé trước giờ chiếu ít nhất 15 phút và xuất trình mã đơn để thanh toán tiền mặt và kích hoạt vé.', 'Hướng dẫn thanh toán tiền mặt tại quầy'],
        ['max_login_attempts', '5', 'Số lần nhập sai mật khẩu tối đa trước khi tự động khóa tài khoản']
    ];

    for (const [key, value, description] of defaults) {
        await pool.query(
            'INSERT IGNORE INTO system_settings (`key`, value, description) VALUES (?, ?, ?)',
            [key, value, description]
        );
    }
}

async function ensureUpcomingShowtimes(daysAhead = 14) {
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const todayStr = `${startDay.getFullYear()}-${pad(startDay.getMonth() + 1)}-${pad(startDay.getDate())}`;

    const tomorrow = new Date(startDay);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowStr = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`;

    const [countRows] = await pool.query(
        "SELECT COUNT(*) AS cnt FROM showtimes WHERE status = 'scheduled' AND start_time >= ? AND start_time < ?",
        [`${todayStr} 00:00:00`, `${tomorrowStr} 00:00:00`]
    );
    if (countRows[0] && Number(countRows[0].cnt) > 0) {
        return;
    }

    const [cinemas] = await pool.query("SELECT id FROM cinemas WHERE status = 'active' ORDER BY id ASC");
    const [rooms] = await pool.query("SELECT id, screen_type, cinema_id FROM rooms WHERE status = 'active' ORDER BY cinema_id ASC, id ASC");
    const [movies] = await pool.query("SELECT id, duration FROM movies WHERE status = 'now_showing' ORDER BY id ASC");
    if (cinemas.length === 0 || rooms.length === 0 || movies.length === 0) {
        return;
    }

    const roomsByCinema = new Map();
    for (const r of rooms) {
        if (!roomsByCinema.has(r.cinema_id)) roomsByCinema.set(r.cinema_id, []);
        roomsByCinema.get(r.cinema_id).push(r);
    }

    const dates = [];
    for (let i = 0; i < daysAhead; i++) {
        const d = new Date(startDay);
        d.setDate(d.getDate() + i);
        const year = d.getFullYear();
        const month = d.getMonth() + 1;
        const day = d.getDate();
        dates.push({
            dateStr: `${year}-${pad(month)}-${pad(day)}`,
            year,
            month,
            day,
            isWeekend: d.getDay() === 0 || d.getDay() === 6
        });
    }

    const [existingRows] = await pool.query(`
        SELECT st.movie_id, r.cinema_id,
               DATE_FORMAT(st.start_time, '%Y-%m-%d') AS d_str,
               DATE_FORMAT(st.start_time, '%H:%i') AS t_str
        FROM showtimes st
        JOIN rooms r ON st.room_id = r.id
        WHERE st.status = 'scheduled' AND DATE(st.start_time) BETWEEN ? AND ?
    `, [dates[0].dateStr, dates[dates.length - 1].dateStr]);

    const existingPerKey = new Map();
    for (const row of existingRows) {
        const key = `${row.cinema_id}|${row.movie_id}|${row.d_str}`;
        if (!existingPerKey.has(key)) existingPerKey.set(key, new Set());
        existingPerKey.get(key).add(row.t_str);
    }

    const timeBands = [
        { minStart: 8 * 60, minEnd: 10 * 60 + 59, slots: [[8, 30], [9, 0], [9, 30], [10, 0]] },
        { minStart: 11 * 60, minEnd: 13 * 60 + 29, slots: [[11, 15], [11, 45], [12, 15], [12, 45]] },
        { minStart: 13 * 60 + 30, minEnd: 16 * 60 + 14, slots: [[14, 0], [14, 30], [15, 0], [15, 30]] },
        { minStart: 16 * 60 + 15, minEnd: 18 * 60 + 59, slots: [[16, 45], [17, 15], [17, 45], [18, 15]] },
        { minStart: 19 * 60, minEnd: 21 * 60 + 44, slots: [[19, 30], [20, 0], [20, 30], [21, 0]] },
        { minStart: 21 * 60 + 45, minEnd: 23 * 60 + 59, slots: [[22, 15], [22, 45], [23, 15], [23, 40]] }
    ];
    const toMinutes = (hhmm) => {
        const parts = String(hhmm).split(':');
        return Number(parts[0]) * 60 + Number(parts[1]);
    };

    const toInsert = [];
    for (let dIdx = 0; dIdx < dates.length; dIdx++) {
        const { dateStr, year, month, day, isWeekend } = dates[dIdx];
        for (const cinema of cinemas) {
            const cinemaRooms = roomsByCinema.get(cinema.id) || [];
            if (cinemaRooms.length === 0) continue;

            for (let mIdx = 0; mIdx < movies.length; mIdx++) {
                const movie = movies[mIdx];
                const duration = Number(movie.duration) || 110;
                const bufferMinutes = 15;
                const key = `${cinema.id}|${movie.id}|${dateStr}`;
                const usedTimes = existingPerKey.get(key) || new Set();
                const usedMins = Array.from(usedTimes).map(toMinutes);
                const seed = cinema.id * 11 + movie.id * 7 + dIdx * 3;

                for (let bIdx = 0; bIdx < timeBands.length; bIdx++) {
                    const band = timeBands[bIdx];
                    if (usedMins.some(m => m >= band.minStart && m <= band.minEnd)) continue;

                    const [h, min] = band.slots[(seed + bIdx) % band.slots.length];
                    const timeTag = `${pad(h)}:${pad(min)}`;
                    if (usedTimes.has(timeTag)) continue;

                    const room = cinemaRooms[(mIdx + bIdx + dIdx) % cinemaRooms.length];
                    const endTotalMin = h * 60 + min + duration + bufferMinutes;
                    let endYear = year, endMonth = month, endDay = day;
                    let endH = Math.floor(endTotalMin / 60);
                    const endM = endTotalMin % 60;
                    if (endH >= 24) {
                        endH -= 24;
                        const nextD = new Date(year, month - 1, day + 1);
                        endYear = nextD.getFullYear();
                        endMonth = nextD.getMonth() + 1;
                        endDay = nextD.getDate();
                    }

                    const startTimeStr = `${dateStr} ${pad(h)}:${pad(min)}:00`;
                    const endTimeStr = `${endYear}-${pad(endMonth)}-${pad(endDay)} ${pad(endH)}:${pad(endM)}:00`;
                    const isEvening = h >= 17;
                    let basePrice = 80000;
                    if (room.screen_type === 'IMAX') {
                        basePrice = (isEvening || isWeekend) ? 140000 : 120000;
                    } else if (room.screen_type === '3D') {
                        basePrice = (isEvening || isWeekend) ? 110000 : 95000;
                    } else {
                        basePrice = (isEvening || isWeekend) ? 90000 : 80000;
                    }

                    toInsert.push([movie.id, room.id, startTimeStr, endTimeStr, bufferMinutes, basePrice, 'scheduled']);
                    usedTimes.add(timeTag);
                    usedMins.push(h * 60 + min);
                }
            }
        }
    }

    const batchSize = 2000;
    for (let i = 0; i < toInsert.length; i += batchSize) {
        const batch = toInsert.slice(i, i + batchSize);
        await pool.query(
            'INSERT INTO showtimes (movie_id, room_id, start_time, end_time, buffer_minutes, base_price, status) VALUES ?',
            [batch]
        );
    }
    if (toInsert.length > 0) {
        console.log(`✅ Đã tự động bổ sung ${toInsert.length} suất chiếu cho ${daysAhead} ngày tới (${dates[0].dateStr} -> ${dates[dates.length - 1].dateStr})`);
    }
}

async function backfillSeedPlainPasswords() {
    const [rows] = await pool.query(
        'SELECT id, email, password_hash, password_plain FROM users WHERE password_plain IS NULL'
    );
    if (!rows || rows.length === 0) return;

    const knownSeeds = {
        'admin@cinema.com': 'admin123',
        'manager@cinema.com': 'manager123',
        'staff@cinema.com': 'staff123',
        'client@cinema.com': 'client123',
        'mai.le@cinema.com': 'client123',
        'cuong.pham@gmail.com': 'client123'
    };

    for (const row of rows) {
        const candidate = knownSeeds[String(row.email || '').toLowerCase()];
        if (candidate && row.password_hash && bcrypt.compareSync(candidate, row.password_hash)) {
            await pool.query('UPDATE users SET password_plain = ? WHERE id = ?', [candidate, row.id]);
        }
    }
}

async function initDatabase() {
    try {
        const [tables] = await pool.query("SHOW TABLES LIKE 'movies'");
        if (tables.length === 0) {
            console.log('📌 Chưa tìm thấy các bảng trong MySQL, đang tự động nạp schema_mysql.sql...');
            const schemaPath = path.join(__dirname, 'schema_mysql.sql');
            if (fs.existsSync(schemaPath)) {
                const rawSchemaSql = fs.readFileSync(schemaPath, 'utf8');
                // Loại bỏ CREATE DATABASE / USE để tương thích với DB cloud (tên DB cố định như test/defaultdb)
                const schemaSql = rawSchemaSql
                    .replace(/^\s*CREATE\s+DATABASE\s+[^;]+;\s*$/gim, '')
                    .replace(/^\s*USE\s+[^;]+;\s*$/gim, '');
                await pool.query(schemaSql);
                console.log('✅ Khởi tạo cấu trúc bảng MySQL thành công!');
            }
        }

        // Migration an toàn cho khóa tài khoản sai mật khẩu & duyệt thanh toán đơn hàng
        await ensureColumn('users', 'failed_login_attempts', 'failed_login_attempts INT NOT NULL DEFAULT 0');
        await ensureColumn('users', 'locked_at', 'locked_at DATETIME NULL');
        await ensureColumn('users', 'password_plain', 'password_plain VARCHAR(255) NULL');
        await ensureColumn('bookings', 'confirmed_by', 'confirmed_by INT NULL');
        await ensureColumn('bookings', 'confirmed_at', 'confirmed_at DATETIME NULL');
        await ensureColumn('bookings', 'payment_note', 'payment_note VARCHAR(255) NULL');

        await backfillSeedPlainPasswords();

        await seedDefaultPaymentSettings();
        await ensureIndex('tickets', 'idx_tickets_showtime_seat', 'showtime_id, seat_id');
        await dropIndexIfExists('tickets', 'uk_showtime_seat');
        await ensureIndex('showtimes', 'idx_showtimes_status_start', 'status, start_time');
        await ensureIndex('showtimes', 'idx_showtimes_start', 'start_time');
        await ensureIndex('bookings', 'idx_bookings_status_pay_created', 'booking_status, payment_status, created_at');
        await ensureUpcomingShowtimes(14);
    } catch (err) {
        console.error('⚠️ Lỗi kiểm tra / khởi tạo CSDL MySQL:', err.message);
    }
}

const initReady = initDatabase();

module.exports = {
    pool,
    initReady,
    // Helper lấy danh sách nhiều bản ghi
    async query(sql, params = []) {
        const [rows] = await pool.query(sql, params);
        return rows;
    },
    // Helper lấy 1 bản ghi duy nhất
    async get(sql, params = []) {
        const [rows] = await pool.query(sql, params);
        return rows && rows.length > 0 ? rows[0] : null;
    },
    // Helper thực thi INSERT, UPDATE, DELETE
    async run(sql, params = []) {
        const [result] = await pool.query(sql, params);
        return {
            lastInsertRowid: result.insertId,
            changes: result.affectedRows,
            insertId: result.insertId,
            affectedRows: result.affectedRows
        };
    },
    // Helper chạy raw script hoặc multi-statements
    async exec(sql) {
        return pool.query(sql);
    },
    // Shim tương thích cú pháp db.prepare cho các truy vấn cũ
    db: {
        prepare(sql) {
            return {
                run: async (...params) => {
                    const [res] = await pool.query(sql, params);
                    return {
                        lastInsertRowid: res.insertId,
                        changes: res.affectedRows,
                        insertId: res.insertId,
                        affectedRows: res.affectedRows
                    };
                },
                all: async (...params) => {
                    const [rows] = await pool.query(sql, params);
                    return rows;
                },
                get: async (...params) => {
                    const [rows] = await pool.query(sql, params);
                    return rows && rows.length > 0 ? rows[0] : null;
                }
            };
        }
    }
};
