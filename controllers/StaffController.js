const Movie = require('../models/Movie');
const Showtime = require('../models/Showtime');
const Seat = require('../models/Seat');
const Combo = require('../models/Combo');
const Booking = require('../models/Booking');
const Ticket = require('../models/Ticket');
const { query, get } = require('../database/db');
const { getSystemSettings, getEnabledPaymentMethods } = require('../services/paymentConfig');
const { bookingEvents } = require('../services/bookingEvents');

class StaffController {
    // 1. Giao diện bán vé tại quầy (POS Counter)
    static async pos(req, res) {
        try {
            const nowLocal = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            const todayStr = `${nowLocal.getFullYear()}-${pad(nowLocal.getMonth() + 1)}-${pad(nowLocal.getDate())}`;
            const nowLocalStr = `${todayStr} ${pad(nowLocal.getHours())}:${pad(nowLocal.getMinutes())}:${pad(nowLocal.getSeconds())}`;
            const bounds = Showtime.getDayBounds(todayStr);

            const activeStaff = req.currentUser || req.session.adminUser || req.session.user;
            // Xác định rạp đang bán vé: query param > cookie > user cinema_id > mặc định 1
            let selectedCinemaId = req.query.cinema_id || req.cookies.selectedCinemaId;
            if (!selectedCinemaId && activeStaff && activeStaff.cinema_id) {
                selectedCinemaId = activeStaff.cinema_id;
            }
            if (!selectedCinemaId) {
                selectedCinemaId = 1;
            }
            selectedCinemaId = Number(selectedCinemaId);

            // Chạy song song các truy vấn độc lập và dùng range scan thay cho DATE()
            const [combos, cinemas, showtimes, paymentSettings] = await Promise.all([
                Combo.getAllActive(),
                query('SELECT * FROM cinemas WHERE status = "active" ORDER BY id ASC'),
                query(`
                    SELECT st.*, m.title as movie_title, m.poster_url, m.duration,
                           r.room_name, r.screen_type, r.cinema_id,
                           c.name as cinema_name, c.city as cinema_city, c.address as cinema_address
                    FROM showtimes st
                    JOIN movies m ON st.movie_id = m.id
                    JOIN rooms r ON st.room_id = r.id
                    JOIN cinemas c ON r.cinema_id = c.id
                    WHERE st.status = 'scheduled' AND st.start_time > ? AND st.start_time < ? AND r.cinema_id = ?
                    ORDER BY st.start_time ASC
                `, [nowLocalStr, bounds.end, selectedCinemaId]),
                getSystemSettings()
            ]);

            const currentCinema = cinemas.find(c => Number(c.id) === selectedCinemaId) || cinemas[0];

            // Chỉ liệt kê trong bộ lọc các phim thực sự có suất chiếu còn hiệu lực hôm nay tại cơ sở
            const movieMap = new Map();
            for (const st of showtimes) {
                if (!movieMap.has(st.movie_id)) {
                    movieMap.set(st.movie_id, { id: st.movie_id, title: st.movie_title });
                }
            }
            const movies = Array.from(movieMap.values()).sort((a, b) => a.title.localeCompare(b.title, 'vi'));

            const paymentMethods = getEnabledPaymentMethods(paymentSettings);

            res.render('staff/pos', {
                title: 'Hệ Thống Bán Vé Tại Quầy (POS Counter)',
                movies,
                showtimes,
                combos,
                cinemas,
                selectedCinemaId,
                currentCinema,
                todayStr,
                serverNowMs: Date.now(),
                paymentSettings,
                paymentMethods,
                staffUser: activeStaff
            });
        } catch (err) {
            console.error('Lỗi POS:', err);
            res.redirect('/');
        }
    }

    static apiShowtimesStream(req, res) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

        const onChange = (payload) => {
            if (payload) {
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
            }
        };
        bookingEvents.on('showtime_change', onChange);

        const heartbeat = setInterval(() => {
            res.write(': ping\n\n');
        }, 25000);

        req.on('close', () => {
            clearInterval(heartbeat);
            bookingEvents.off('showtime_change', onChange);
        });
    }

    // API lấy sơ đồ ghế cho POS
    static async apiPosSeats(req, res) {
        try {
            const showtimeId = req.params.showtimeId;
            const seats = await Seat.getSeatsWithStatusForShowtime(showtimeId, req.sessionID);
            
            const seatsByRow = {};
            seats.forEach(s => {
                if (!seatsByRow[s.seat_row]) {
                    seatsByRow[s.seat_row] = [];
                }
                seatsByRow[s.seat_row].push(s);
            });

            res.json({
                success: true,
                seatsByRow
            });
        } catch (err) {
            const isProd = process.env.NODE_ENV === 'production';
            res.status(500).json({
                success: false,
                message: isProd ? 'Không thể tải sơ đồ ghế lúc này!' : err.message
            });
        }
    }

    // Xử lý hoàn tất đơn hàng POS tại quầy
    static async posCheckout(req, res) {
        const {
            showtime_id,
            seat_ids,
            combos,
            customer_name,
            customer_phone,
            payment_method
        } = req.body;

        try {
            const showtime = await get('SELECT id, start_time, status FROM showtimes WHERE id = ?', [showtime_id]);
            if (!showtime || showtime.status !== 'scheduled' || new Date(showtime.start_time) <= new Date()) {
                return res.status(400).json({
                    success: false,
                    message: 'Suất chiếu này đã qua giờ chiếu hoặc đã bị hủy, không thể xuất vé!'
                });
            }

            const parsedSeatIds = typeof seat_ids === 'string' ? JSON.parse(seat_ids) : seat_ids;
            const seatIdSet = new Set(
                Array.isArray(parsedSeatIds)
                    ? parsedSeatIds.map(Number).filter(id => Number.isInteger(id) && id > 0)
                    : []
            );
            if (seatIdSet.size === 0) {
                return res.status(400).json({ success: false, message: 'Vui lòng chọn ít nhất 1 ghế để xuất vé!' });
            }
            const parsedCombos = combos ? (typeof combos === 'string' ? JSON.parse(combos) : combos) : [];

            const allSeats = await Seat.getSeatsWithStatusForShowtime(showtime_id, req.sessionID);
            const selectedSeats = allSeats
                .filter(s => seatIdSet.has(Number(s.id)) && (s.current_status === 'available' || s.current_status === 'selected'))
                .map(s => ({
                    id: s.id,
                    seat_code: s.seat_code,
                    price: s.calculated_price
                }));

            if (selectedSeats.length !== seatIdSet.size) {
                return res.status(400).json({ success: false, message: 'Ghế đã chọn không hợp lệ hoặc đã có người đặt!' });
            }

            const comboList = [];
            for (const c of parsedCombos) {
                const qty = parseInt(c && c.quantity, 10);
                if (Number.isInteger(qty) && qty >= 1 && qty <= 50) {
                    const comboObj = await Combo.findById(c.id);
                    if (comboObj) {
                        comboList.push({
                            id: comboObj.id,
                            quantity: qty,
                            price: comboObj.price
                        });
                    }
                }
            }

            const activeStaff = req.currentUser || req.session.adminUser || req.session.user;
            const result = await Booking.createBooking({
                userId: null,
                customerName: customer_name || 'Khách vãng lai (Quầy)',
                customerEmail: 'pos@cinema.com',
                customerPhone: customer_phone || '',
                showtimeId: Number(showtime_id),
                seats: selectedSeats,
                combos: comboList,
                paymentMethod: payment_method || 'cash',
                bookingType: 'pos',
                createdBy: activeStaff ? activeStaff.id : null,
                sessionId: req.sessionID
            });

            res.json({
                success: true,
                message: 'Xuất vé tại quầy thành công!',
                bookingCode: result.bookingCode,
                tickets: result.tickets
            });
        } catch (err) {
            console.error('Lỗi POS checkout:', err);
            const isProd = process.env.NODE_ENV === 'production';
            res.status(500).json({
                success: false,
                message: isProd ? 'Lỗi hệ thống khi tạo vé tại quầy. Vui lòng thử lại!' : 'Lỗi khi tạo vé tại quầy: ' + err.message
            });
        }
    }

    // 2. Giao diện Soát vé QR tại quầy (Staff Ticket Scanner & Verification)
    static async scanTicket(req, res) {
        try {
            const prefillCode = req.query.code || '';
            const recentScans = await Ticket.getTodayScanned();

            res.render('staff/scan-ticket', {
                title: 'Soát Vé QR Code Tại Cửa Phòng Chiếu',
                prefillCode,
                recentScans
            });
        } catch (err) {
            console.error('Lỗi scan ticket view:', err);
            res.redirect('/');
        }
    }

    // API Kiểm tra thông tin vé khi quét mã QR
    static async apiCheckTicket(req, res) {
        try {
            let code = req.query.code || req.body.code;
            if (!code) {
                return res.status(400).json({ success: false, message: 'Vui lòng cung cấp mã vé hoặc mã đơn hàng!' });
            }

            code = code.trim();

            // Nếu mã quét là JSON (từ QR), trích xuất ticket_code hoặc bkg
            if (code.startsWith('{')) {
                try {
                    const parsed = JSON.parse(code);
                    code = parsed.code || parsed.ticket_code || parsed.bkg || code;
                } catch (e) {
                    // Giữ nguyên chuỗi
                }
            }

            const ticket = await Ticket.findByCode(code);
            if (!ticket) {
                return res.status(404).json({
                    success: false,
                    status: 'not_found',
                    message: `Không tìm thấy mã vé hoặc mã đơn hàng "${code}" trên hệ thống!`
                });
            }

            res.json({
                success: true,
                ticket
            });
        } catch (err) {
            const isProd = process.env.NODE_ENV === 'production';
            res.status(500).json({
                success: false,
                message: isProd ? 'Không thể kiểm tra thông tin vé lúc này!' : err.message
            });
        }
    }

    // API Xác nhận soát vé (Check-in)
    static async apiConfirmCheckIn(req, res) {
        try {
            let { code } = req.body;
            if (!code) {
                return res.status(400).json({ success: false, message: 'Vui lòng cung cấp mã vé hoặc mã đơn hàng!' });
            }

            code = code.trim();
            if (code.startsWith('{')) {
                try {
                    const parsed = JSON.parse(code);
                    code = parsed.code || parsed.ticket_code || parsed.bkg || code;
                } catch (e) {}
            }

            const activeStaff = req.currentUser || req.session.adminUser || req.session.user;
            const staffId = activeStaff ? activeStaff.id : 3;
            const result = await Ticket.checkIn(code, staffId);

            res.json(result);
        } catch (err) {
            const isProd = process.env.NODE_ENV === 'production';
            res.status(500).json({
                success: false,
                message: isProd ? 'Không thể xác nhận soát vé lúc này!' : err.message
            });
        }
    }

    // 3. Lịch sử soát vé hôm nay
    static async history(req, res) {
        try {
            const scannedTickets = await Ticket.getTodayScanned();
            res.render('staff/history', {
                title: 'Lịch Sử Soát Vé Hôm Nay',
                scannedTickets
            });
        } catch (err) {
            console.error('Lỗi history:', err);
            res.redirect('/staff/scan');
        }
    }
}

module.exports = StaffController;
