const crypto = require('crypto');
const { pool, query, get, run } = require('../database/db');
const QRCode = require('qrcode');
const { emitBookingEvent } = require('../services/bookingEvents');
const { formatPaymentMethod } = require('../services/paymentConfig');

const CAPACITY_CACHE_TTL_MS = 30000;
const capacityCache = new Map();

async function getCachedCapacity(cid) {
    const key = cid ? String(cid) : 'all';
    const now = Date.now();
    const cached = capacityCache.get(key);
    if (cached && cached.expiresAt > now) {
        return cached.value;
    }
    const row = await get(`
        SELECT COALESCE(SUM(s.cnt * r.total_seats), 1) as capacity
        FROM rooms r
        JOIN (SELECT room_id, COUNT(*) AS cnt FROM showtimes WHERE status != 'cancelled' GROUP BY room_id) s
          ON s.room_id = r.id
        ${cid ? 'WHERE r.cinema_id = ?' : ''}
    `, cid ? [cid] : []);
    const cap = row ? Number(row.capacity || 1) : 1;
    capacityCache.set(key, { value: cap, expiresAt: now + CAPACITY_CACHE_TTL_MS });
    return cap;
}

class Booking {
    static invalidateCapacityCache() {
        capacityCache.clear();
    }
    static async createBooking({
        userId = null,
        customerName,
        customerEmail,
        customerPhone,
        showtimeId,
        seats, // Array of { id, price, seat_code }
        combos = [], // Array of { id, quantity, price }
        paymentMethod = 'mbbank_qr',
        bookingType = 'online',
        paymentStatus = null,
        bookingStatus = null,
        paymentNote = null,
        createdBy = null,
        sessionId = null
    }) {
        if (!Array.isArray(seats) || seats.length === 0) {
            throw new Error('Vui lòng chọn ít nhất 1 ghế để đặt vé!');
        }

        // Tính tổng tiền vé
        const seatTotal = seats.reduce((sum, s) => sum + Number(s.price), 0);
        // Tính tổng tiền combo
        const comboTotal = combos.reduce((sum, c) => sum + (Number(c.price) * Number(c.quantity)), 0);
        const totalAmount = seatTotal + comboTotal;

        // Mặc định: đặt online cần Admin xác nhận đã nhận tiền ('pending'); bán POS tại quầy thu tiền trực tiếp ('paid')
        const resolvedPaymentStatus = paymentStatus || (bookingType === 'pos' ? 'paid' : 'pending');
        const resolvedBookingStatus = bookingStatus || (resolvedPaymentStatus === 'paid' ? 'confirmed' : 'pending');

        // Sinh mã booking ngẫu nhiên an toàn bằng crypto
        const datePrefix = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const randomSuffix = crypto.randomBytes(4).toString('hex').toUpperCase();
        const bookingCode = `BKG-${datePrefix}-${randomSuffix}`;

        // Chuẩn bị trước QR Code trước khi mở transaction để giảm thời gian giữ lock DB
        const preparedTickets = [];
        for (let i = 0; i < seats.length; i++) {
            const seat = seats[i];
            const tktSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
            const ticketCode = `TKT-${datePrefix}-${seat.seat_code}-${tktSuffix}`;

            const qrPayload = JSON.stringify({
                code: ticketCode,
                bkg: bookingCode,
                seat: seat.seat_code,
                st: showtimeId
            });

            const qrDataUrl = await QRCode.toDataURL(qrPayload, {
                errorCorrectionLevel: 'H',
                margin: 2,
                width: 250
            });

            preparedTickets.push({
                seat_id: seat.id,
                ticket_code: ticketCode,
                seat_code: seat.seat_code,
                price: seat.price,
                qr_data: qrDataUrl
            });
        }

        const seatIds = seats.map(s => Number(s.id));
        const conn = await pool.getConnection();
        let bookingId;

        try {
            await conn.beginTransaction();

            // Khóa dòng suất chiếu để tuần tự hóa kiểm tra tránh trùng ghế đồng thời (Double-Booking Race Condition)
            await conn.query('SELECT id FROM showtimes WHERE id = ? FOR UPDATE', [showtimeId]);

            // Khóa kiểm tra tránh đặt trùng ghế đồng thời (cho phép đặt lại ghế nếu đơn cũ đã cancelled)
            const [existingBooked] = await conn.query(`
                SELECT t.seat_id
                FROM tickets t
                JOIN bookings b ON t.booking_id = b.id
                WHERE t.showtime_id = ?
                  AND t.seat_id IN (?)
                  AND b.booking_status != 'cancelled'
                FOR UPDATE
            `, [showtimeId, seatIds]);
            if (existingBooked.length > 0) {
                throw new Error('Một hoặc nhiều ghế bạn chọn vừa được người khác đặt! Vui lòng chọn ghế khác.');
            }

            // Chèn đơn đặt vé
            const [bookingRes] = await conn.query(`
                INSERT INTO bookings (
                    booking_code, user_id, customer_name, customer_email, customer_phone,
                    showtime_id, total_amount, payment_method, payment_status, booking_status,
                    booking_type, payment_note, confirmed_by, confirmed_at, created_by
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                bookingCode, userId, customerName, customerEmail, customerPhone,
                showtimeId, totalAmount, paymentMethod, resolvedPaymentStatus, resolvedBookingStatus,
                bookingType, paymentNote,
                resolvedPaymentStatus === 'paid' ? createdBy : null,
                resolvedPaymentStatus === 'paid' ? new Date().toISOString().replace('T', ' ').substring(0, 19) : null,
                createdBy
            ]);
            bookingId = bookingRes.insertId;

            for (const t of preparedTickets) {
                await conn.query(`
                    INSERT INTO tickets (ticket_code, booking_id, showtime_id, seat_id, price, qr_data, status)
                    VALUES (?, ?, ?, ?, ?, ?, 'unused')
                `, [t.ticket_code, bookingId, showtimeId, t.seat_id, t.price, t.qr_data]);
            }

            // Chèn combo nếu có
            if (combos && combos.length > 0) {
                for (const c of combos) {
                    if (c.quantity > 0) {
                        const lineTotal = c.quantity * c.price;
                        await conn.query(`
                            INSERT INTO booking_combos (booking_id, combo_id, quantity, unit_price, total_price)
                            VALUES (?, ?, ?, ?, ?)
                        `, [bookingId, c.id, c.quantity, c.price, lineTotal]);
                    }
                }
            }

            // Xóa khóa ghế tạm thời của session
            if (sessionId) {
                await conn.query('DELETE FROM seat_locks WHERE showtime_id = ? AND session_id = ?', [showtimeId, sessionId]);
            }

            await conn.commit();
        } catch (err) {
            try {
                await conn.rollback();
            } catch (_) {}
            throw err;
        } finally {
            conn.release();
        }

        const createdTickets = preparedTickets.map(({ ticket_code, seat_code, price, qr_data }) => ({
            ticket_code,
            seat_code,
            price,
            qr_data
        }));

        // Phát sự kiện thời gian thực tới Admin & Manager & Client sau khi commit thành công
        emitBookingEvent('created', {
            bookingId,
            bookingCode,
            userId,
            customer_name: customerName,
            total_amount: totalAmount,
            ticket_count: createdTickets.length,
            payment_status: resolvedPaymentStatus,
            booking_status: resolvedBookingStatus,
            payment_method: paymentMethod,
            payment_method_label: formatPaymentMethod(paymentMethod)
        });

        return {
            bookingId,
            bookingCode,
            totalAmount,
            paymentStatus: resolvedPaymentStatus,
            bookingStatus: resolvedBookingStatus,
            tickets: createdTickets
        };
    }

    static async findById(id) {
        return await get(`
            SELECT b.*, 
                   st.start_time, st.end_time, st.room_id,
                   m.title as movie_title, m.poster_url, m.duration, m.age_rating,
                   r.room_name, r.screen_type,
                   c.name as cinema_name, c.address as cinema_address, c.city as cinema_city,
                   u.full_name as user_name,
                   conf.full_name as confirmed_by_name
            FROM bookings b
            JOIN showtimes st ON b.showtime_id = st.id
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            LEFT JOIN users u ON b.user_id = u.id
            LEFT JOIN users conf ON b.confirmed_by = conf.id
            WHERE b.id = ?
        `, [id]);
    }

    static async findByCode(code) {
        return await get(`
            SELECT b.*, 
                   st.start_time, st.end_time, st.room_id,
                   m.title as movie_title, m.poster_url, m.duration, m.age_rating,
                   r.room_name, r.screen_type,
                   c.name as cinema_name, c.address as cinema_address, c.city as cinema_city,
                   u.full_name as user_name,
                   conf.full_name as confirmed_by_name
            FROM bookings b
            JOIN showtimes st ON b.showtime_id = st.id
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            LEFT JOIN users u ON b.user_id = u.id
            LEFT JOIN users conf ON b.confirmed_by = conf.id
            WHERE b.booking_code = ?
        `, [code]);
    }

    static async getByUserId(userId) {
        return await query(`
            SELECT b.*, 
                   st.start_time, st.end_time,
                   m.title as movie_title, m.poster_url,
                   r.room_name,
                   (SELECT COUNT(*) FROM tickets WHERE booking_id = b.id) as ticket_count
            FROM bookings b
            JOIN showtimes st ON b.showtime_id = st.id
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            WHERE b.user_id = ?
            ORDER BY b.created_at DESC
        `, [userId]);
    }

    static async getTicketsByBookingId(bookingId) {
        return await query(`
            SELECT t.*, s.seat_row, s.seat_number, s.seat_code, s.seat_type
            FROM tickets t
            JOIN seats s ON t.seat_id = s.id
            WHERE t.booking_id = ?
            ORDER BY s.seat_row ASC, s.seat_number ASC
        `, [bookingId]);
    }

    static async getCombosByBookingId(bookingId) {
        return await query(`
            SELECT bc.*, c.name as combo_name, c.image_url
            FROM booking_combos bc
            JOIN combos c ON bc.combo_id = c.id
            WHERE bc.booking_id = ?
        `, [bookingId]);
    }

    static async getAll(statusFilter = null, cinemaId = null) {
        const conditions = [];
        const params = [];
        if (statusFilter === 'pending') {
            conditions.push("b.payment_status = 'pending' AND b.booking_status != 'cancelled'");
        } else if (statusFilter === 'paid') {
            conditions.push("b.payment_status = 'paid' AND b.booking_status != 'cancelled'");
        } else if (statusFilter === 'cancelled') {
            conditions.push("(b.booking_status = 'cancelled' OR b.payment_status = 'failed')");
        }
        if (cinemaId) {
            conditions.push('r.cinema_id = ?');
            params.push(Number(cinemaId));
        }
        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

        return await query(`
            SELECT b.*, 
                   m.title as movie_title,
                   r.room_name,
                   c.name as cinema_name,
                   st.start_time,
                   conf.full_name as confirmed_by_name,
                   (SELECT COUNT(*) FROM tickets WHERE booking_id = b.id) as ticket_count
            FROM bookings b
            JOIN showtimes st ON b.showtime_id = st.id
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            LEFT JOIN users conf ON b.confirmed_by = conf.id
            ${whereClause}
            ORDER BY CASE WHEN b.payment_status = 'pending' AND b.booking_status != 'cancelled' THEN 0 ELSE 1 END, b.created_at DESC
        `, params);
    }

    static async getStatusCounts(cinemaId = null) {
        const joinSql = cinemaId
            ? 'JOIN showtimes st ON b.showtime_id = st.id JOIN rooms r ON st.room_id = r.id'
            : '';
        const whereSql = cinemaId ? 'WHERE r.cinema_id = ?' : '';
        const params = cinemaId ? [Number(cinemaId)] : [];

        const row = await get(`
            SELECT
                COUNT(*) as total,
                SUM(CASE WHEN b.payment_status = 'pending' AND b.booking_status != 'cancelled' THEN 1 ELSE 0 END) as pending,
                SUM(CASE WHEN b.payment_status = 'paid' AND b.booking_status != 'cancelled' THEN 1 ELSE 0 END) as paid,
                SUM(CASE WHEN b.booking_status = 'cancelled' OR b.payment_status = 'failed' THEN 1 ELSE 0 END) as cancelled
            FROM bookings b
            ${joinSql}
            ${whereSql}
        `, params);
        return {
            total: Number(row?.total || 0),
            pending: Number(row?.pending || 0),
            paid: Number(row?.paid || 0),
            cancelled: Number(row?.cancelled || 0)
        };
    }

    static async confirmPayment(bookingId, adminUserId) {
        const booking = await get('SELECT id, payment_status, booking_status FROM bookings WHERE id = ?', [bookingId]);
        if (!booking) {
            return { success: false, message: 'Không tìm thấy đơn hàng!' };
        }
        if (booking.booking_status === 'cancelled') {
            return { success: false, message: 'Không thể duyệt đơn hàng đã bị hủy!' };
        }
        if (booking.payment_status === 'paid') {
            return { success: true, alreadyPaid: true, message: 'Đơn hàng đã ở trạng thái đã thanh toán!' };
        }

        await run(`
            UPDATE bookings
            SET payment_status = 'paid',
                booking_status = 'confirmed',
                confirmed_by = ?,
                confirmed_at = NOW()
            WHERE id = ?
        `, [adminUserId, bookingId]);

        const updated = await this.findById(bookingId);
        if (updated) {
            emitBookingEvent('confirmed', {
                bookingId: updated.id,
                bookingCode: updated.booking_code,
                userId: updated.user_id,
                payment_status: updated.payment_status,
                booking_status: updated.booking_status,
                confirmed_at: updated.confirmed_at,
                confirmed_by_name: updated.confirmed_by_name
            });
        }

        return {
            success: true,
            booking: updated,
            message: 'Đã xác nhận nhận tiền! Đơn hàng đã chuyển sang trạng thái Đã thanh toán.'
        };
    }

    static async cancelBooking(bookingId, adminUserId, reason = 'Quản trị viên hủy đơn do chưa nhận được thanh toán') {
        const booking = await get('SELECT id, payment_status, booking_status FROM bookings WHERE id = ?', [bookingId]);
        if (!booking) {
            return { success: false, message: 'Không tìm thấy đơn hàng!' };
        }
        if (booking.booking_status === 'cancelled') {
            return { success: true, message: 'Đơn hàng đã bị hủy trước đó!' };
        }

        await run(`
            UPDATE bookings
            SET payment_status = CASE WHEN payment_status = 'paid' THEN 'refunded' ELSE 'failed' END,
                booking_status = 'cancelled',
                payment_note = ?,
                confirmed_by = ?,
                confirmed_at = NOW()
            WHERE id = ?
        `, [reason, adminUserId, bookingId]);

        await run(`
            UPDATE tickets
            SET status = 'cancelled'
            WHERE booking_id = ? AND status = 'unused'
        `, [bookingId]);

        const updated = await this.findById(bookingId);
        if (updated) {
            emitBookingEvent('cancelled', {
                bookingId: updated.id,
                bookingCode: updated.booking_code,
                userId: updated.user_id,
                payment_status: updated.payment_status,
                booking_status: updated.booking_status,
                payment_note: updated.payment_note,
                confirmed_at: updated.confirmed_at,
                confirmed_by_name: updated.confirmed_by_name
            });
        }

        return {
            success: true,
            booking: updated,
            message: 'Đã hủy đơn hàng và giải phóng ghế ngồi!'
        };
    }

    static async confirmGatewayPayment(bookingId, paymentNote = null) {
        const res = await run(`
            UPDATE bookings
            SET payment_status = 'paid',
                booking_status = 'confirmed',
                payment_note = COALESCE(?, payment_note),
                confirmed_by = NULL,
                confirmed_at = NOW()
            WHERE id = ?
              AND payment_status = 'pending'
              AND booking_status != 'cancelled'
        `, [paymentNote, bookingId]);

        const updated = await this.findById(bookingId);
        if (!updated) {
            return { success: false, message: 'Không tìm thấy đơn hàng!' };
        }

        if (res.affectedRows > 0) {
            emitBookingEvent('confirmed', {
                bookingId: updated.id,
                bookingCode: updated.booking_code,
                userId: updated.user_id,
                payment_status: updated.payment_status,
                booking_status: updated.booking_status,
                payment_note: updated.payment_note,
                confirmed_at: updated.confirmed_at,
                confirmed_by_name: null
            });
            return { success: true, alreadyConfirmed: false, booking: updated };
        }

        return {
            success: updated.payment_status === 'paid' && updated.booking_status !== 'cancelled',
            alreadyConfirmed: true,
            booking: updated
        };
    }

    static async failGatewayPayment(bookingId, reason = 'Giao dịch thanh toán qua cổng VNPAY không thành công') {
        const res = await run(`
            UPDATE bookings
            SET payment_status = 'failed',
                booking_status = 'cancelled',
                payment_note = ?
            WHERE id = ?
              AND payment_status = 'pending'
              AND booking_status != 'cancelled'
        `, [String(reason).slice(0, 255), bookingId]);

        if (res.affectedRows > 0) {
            await run(`
                UPDATE tickets
                SET status = 'cancelled'
                WHERE booking_id = ? AND status = 'unused'
            `, [bookingId]);
        }

        const updated = await this.findById(bookingId);
        if (updated && res.affectedRows > 0) {
            emitBookingEvent('cancelled', {
                bookingId: updated.id,
                bookingCode: updated.booking_code,
                userId: updated.user_id,
                payment_status: updated.payment_status,
                booking_status: updated.booking_status,
                payment_note: updated.payment_note
            });
        }

        return {
            success: true,
            updated: res.affectedRows > 0,
            booking: updated
        };
    }

    // Thống kê tổng hợp cho Dashboard của Manager
    static async getDashboardStats(cinemaId = null) {
        const cid = cinemaId ? Number(cinemaId) : null;
        const bookingCinemaJoin = cid ? 'JOIN showtimes st ON b.showtime_id = st.id JOIN rooms r ON st.room_id = r.id' : '';
        const topCinemaJoin = cid ? 'JOIN rooms r ON st.room_id = r.id' : '';
        const bookingCinemaAnd = cid ? 'AND r.cinema_id = ?' : '';
        const cidParam = cid ? [cid] : [];

        const pad = (n) => String(n).padStart(2, '0');
        const now = new Date();
        const todayStartDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const tomorrowStartDate = new Date(todayStartDate);
        tomorrowStartDate.setDate(tomorrowStartDate.getDate() + 1);

        const formatDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const todayStart = `${formatDay(todayStartDate)} 00:00:00`;
        const tomorrowStart = `${formatDay(tomorrowStartDate)} 00:00:00`;

        // Doanh thu theo 7 ngày gần nhất (cho Chart.js)
        const days = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date(todayStartDate);
            d.setDate(d.getDate() - i);
            days.push(formatDay(d));
        }
        const sevenDaysStart = `${days[0]} 00:00:00`;

        // Mốc tháng hiện tại & 12 tháng gần nhất
        const currentMonthStartDate = new Date(now.getFullYear(), now.getMonth(), 1);
        const nextMonthStartDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
        const currentMonthStart = `${formatDay(currentMonthStartDate)} 00:00:00`;
        const nextMonthStart = `${formatDay(nextMonthStartDate)} 00:00:00`;
        const currentMonthLabel = `${pad(now.getMonth() + 1)}/${now.getFullYear()}`;

        const months = [];
        for (let i = 11; i >= 0; i--) {
            const mDate = new Date(now.getFullYear(), now.getMonth() - i, 1);
            months.push({
                month_str: `${mDate.getFullYear()}-${pad(mDate.getMonth() + 1)}`,
                label: `T${pad(mDate.getMonth() + 1)}/${mDate.getFullYear()}`
            });
        }
        const twelveMonthsStart = `${months[0].month_str}-01 00:00:00`;

        const [
            totalStats,
            todayStats,
            monthStats,
            ticketsSold,
            soldTicketsRow,
            capCount,
            rows,
            monthRows,
            topMovies,
            seatTypeStats
        ] = await Promise.all([
            // Tổng doanh thu & tổng vé bán
            get(`
                SELECT 
                    COALESCE(SUM(b.total_amount), 0) as total_revenue,
                    COUNT(b.id) as total_bookings
                FROM bookings b
                ${bookingCinemaJoin}
                WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled' ${bookingCinemaAnd}
            `, cidParam),
            // Doanh thu hôm nay (range scan SARGable)
            get(`
                SELECT 
                    COALESCE(SUM(b.total_amount), 0) as today_revenue,
                    COUNT(b.id) as today_bookings
                FROM bookings b
                ${bookingCinemaJoin}
                WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled'
                  AND b.created_at >= ? AND b.created_at < ? ${bookingCinemaAnd}
            `, [todayStart, tomorrowStart, ...cidParam]),
            // Doanh thu tháng hiện tại (range scan SARGable)
            get(`
                SELECT 
                    COALESCE(SUM(b.total_amount), 0) as month_revenue,
                    COUNT(b.id) as month_bookings
                FROM bookings b
                ${bookingCinemaJoin}
                WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled'
                  AND b.created_at >= ? AND b.created_at < ? ${bookingCinemaAnd}
            `, [currentMonthStart, nextMonthStart, ...cidParam]),
            // Tổng số vé bán được
            get(`
                SELECT COUNT(t.id) as count
                FROM tickets t
                JOIN bookings b ON t.booking_id = b.id
                ${bookingCinemaJoin}
                WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled' ${bookingCinemaAnd}
            `, cidParam),
            // Vé đã bán (tổng hợp sức chứa được cache 30s để tránh quét 116k dòng showtimes mỗi lần mở Dashboard)
            get(`
                SELECT COUNT(*) as sold_tickets
                FROM tickets t
                JOIN bookings b ON t.booking_id = b.id
                ${bookingCinemaJoin}
                WHERE b.booking_status != 'cancelled' ${bookingCinemaAnd}
            `, cidParam),
            getCachedCapacity(cid),
            // Doanh thu theo ngày (7 ngày)
            query(`
                SELECT DATE_FORMAT(b.created_at, '%Y-%m-%d') as date_str,
                       COALESCE(SUM(b.total_amount), 0) as revenue,
                       COUNT(b.id) as booking_count
                FROM bookings b
                ${bookingCinemaJoin}
                WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled'
                  AND b.created_at >= ? AND b.created_at < ? ${bookingCinemaAnd}
                GROUP BY DATE_FORMAT(b.created_at, '%Y-%m-%d')
            `, [sevenDaysStart, tomorrowStart, ...cidParam]),
            // Doanh thu theo tháng (12 tháng gần nhất)
            query(`
                SELECT DATE_FORMAT(b.created_at, '%Y-%m') as month_str,
                       COALESCE(SUM(b.total_amount), 0) as revenue,
                       COUNT(b.id) as booking_count
                FROM bookings b
                ${bookingCinemaJoin}
                WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled'
                  AND b.created_at >= ? AND b.created_at < ? ${bookingCinemaAnd}
                GROUP BY DATE_FORMAT(b.created_at, '%Y-%m')
            `, [twelveMonthsStart, nextMonthStart, ...cidParam]),
            // Top 5 phim có doanh thu cao nhất (tổng hợp trước theo movie_id tránh nhân bản tổng tiền & subquery từng dòng)
            query(`
                SELECT 
                    m.title,
                    COALESCE(rev.movie_revenue, 0) as movie_revenue,
                    COALESCE(tkt.tickets_sold, 0) as tickets_sold
                FROM movies m
                LEFT JOIN (
                    SELECT st.movie_id, SUM(b.total_amount) as movie_revenue
                    FROM bookings b
                    JOIN showtimes st ON b.showtime_id = st.id
                    ${topCinemaJoin}
                    WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled' ${bookingCinemaAnd}
                    GROUP BY st.movie_id
                ) rev ON rev.movie_id = m.id
                LEFT JOIN (
                    SELECT st.movie_id, COUNT(t.id) as tickets_sold
                    FROM tickets t
                    JOIN bookings b ON t.booking_id = b.id
                    JOIN showtimes st ON b.showtime_id = st.id
                    ${topCinemaJoin}
                    WHERE b.payment_status = 'paid' AND b.booking_status != 'cancelled' ${bookingCinemaAnd}
                    GROUP BY st.movie_id
                ) tkt ON tkt.movie_id = m.id
                ORDER BY movie_revenue DESC, tickets_sold DESC
                LIMIT 5
            `, cid ? [cid, cid] : []),
            // Thống kê theo loại vé (regular, vip, sweetbox)
            query(`
                SELECT 
                    s.seat_type,
                    COUNT(t.id) as count
                FROM tickets t
                JOIN seats s ON t.seat_id = s.id
                JOIN bookings b ON t.booking_id = b.id
                ${bookingCinemaJoin}
                WHERE b.booking_status != 'cancelled' ${bookingCinemaAnd}
                GROUP BY s.seat_type
            `, cidParam)
        ]);

        const soldCount = soldTicketsRow ? Number(soldTicketsRow.sold_tickets || 0) : 0;
        const occupancyRate = capCount > 0 ? Math.min(100, Math.round((soldCount / capCount) * 1000) / 10) : 0;

        const rowMap = new Map();
        rows.forEach(r => rowMap.set(r.date_str, r));

        const revenueByDays = days.map(d => ({
            date_str: d,
            revenue: Number(rowMap.get(d)?.revenue || 0),
            booking_count: Number(rowMap.get(d)?.booking_count || 0)
        }));

        const monthRowMap = new Map();
        monthRows.forEach(r => monthRowMap.set(r.month_str, r));

        const revenueByMonths = months.map(m => ({
            month_str: m.month_str,
            label: m.label,
            revenue: Number(monthRowMap.get(m.month_str)?.revenue || 0),
            booking_count: Number(monthRowMap.get(m.month_str)?.booking_count || 0)
        }));

        return {
            totalRevenue: totalStats ? Number(totalStats.total_revenue) : 0,
            todayRevenue: todayStats ? Number(todayStats.today_revenue) : 0,
            monthRevenue: monthStats ? Number(monthStats.month_revenue) : 0,
            monthBookings: monthStats ? Number(monthStats.month_bookings) : 0,
            currentMonthLabel,
            totalBookings: totalStats ? Number(totalStats.total_bookings) : 0,
            ticketsSold: ticketsSold ? Number(ticketsSold.count) : 0,
            occupancyRate,
            revenueByDays,
            revenueByMonths,
            topMovies: topMovies.map(m => ({ ...m, movie_revenue: Number(m.movie_revenue), tickets_sold: Number(m.tickets_sold) })),
            seatTypeStats
        };
    }
}

module.exports = Booking;
