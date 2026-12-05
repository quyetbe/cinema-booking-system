require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

async function importDatabase() {
    console.log('====================================================');
    console.log('🔄 BẮT ĐẦU NHẬP CƠ SỞ DỮ LIỆU CINEMA_DB VÀO MYSQL');
    console.log('====================================================');

    const dbName = process.env.DB_NAME || 'cinema_db';
    const useSsl = process.env.DB_SSL === 'true' || process.env.DB_SSL === '1';
    const sslConfig = useSsl
        ? {
            minVersion: 'TLSv1.2',
            rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true'
        }
        : undefined;

    const config = {
        host: process.env.DB_HOST || '127.0.0.1',
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        port: Number(process.env.DB_PORT) || 3306,
        ...(useSsl ? { database: dbName, ssl: sslConfig } : {}),
        multipleStatements: true,
        charset: 'utf8mb4'
    };

    console.log(`📌 Kết nối tới MySQL: ${config.user}@${config.host}:${config.port} (DB: ${dbName}, SSL: ${useSsl})...`);

    let conn;
    try {
        conn = await mysql.createConnection(config);
        console.log('✅ Kết nối MySQL thành công!');

        if (!useSsl) {
            await conn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; USE \`${dbName}\`;`);
        }

        const dumpPath = path.join(__dirname, 'cinema_db_full.sql');
        if (!fs.existsSync(dumpPath)) {
            throw new Error(`Không tìm thấy tệp dump tại: ${dumpPath}`);
        }

        console.log('📌 Đang đọc tệp database/cinema_db_full.sql...');
        const rawBuf = fs.readFileSync(dumpPath);
        let sql;
        if (rawBuf.length >= 2 && rawBuf[0] === 0xFF && rawBuf[1] === 0xFE) {
            sql = rawBuf.slice(2).toString('utf16le');
        } else if (rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF) {
            sql = rawBuf.slice(3).toString('utf8');
        } else {
            sql = rawBuf.toString('utf8');
        }

        console.log('📌 Đang thực thi nạp toàn bộ bảng và dữ liệu mẫu...');
        await conn.query(sql);

        console.log('\n====================================================');
        console.log('🎉 NHẬP CSDL THÀNH CÔNG 100%!');
        console.log(`- Đã nạp dữ liệu vào CSDL: ${dbName}`);
        console.log('- Gồm: 100 bộ phim, 10 cụm rạp, 22 phòng chiếu, 1584 ghế, các tài khoản và suất chiếu.');
        console.log('====================================================\n');
    } catch (err) {
        console.error('❌ LỖI KHI NHẬP CSDL:', err.message);
        console.error('👉 Vui lòng kiểm tra lại cấu hình kết nối MySQL trong .env (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME, DB_SSL).');
    } finally {
        if (conn) await conn.end();
        process.exit(0);
    }
}

importDatabase();
