const Showtime = require('../models/Showtime');
const Seat = require('../models/Seat');
const Combo = require('../models/Combo');
const SeatLock = require('../models/SeatLock');
const Booking = require('../models/Booking');
const Ticket = require('../models/Ticket');
const QRCode = require('qrcode');
const { getSystemSettings, getEnabledPaymentMethods, isAutoPaymentMethod } = require('../services/paymentConfig');
const { bookingEvents } = require('../services/bookingEvents');
const vnpayService = require('../services/vnpayService');

const isProd = process.env.NODE_ENV === 'production';

function hasAnyLogin(req) {
    return Boolean((req.session && (req.session.adminUser || req.session.clientUser)) || req.currentUser);
}

function canAccessBooking(req, booking) {
    if (!booking) return false;
    const adminUser = req.session && req.session.adminUser;
    if (adminUser && ['admin', 'manager', 'staff'].includes(adminUser.role_name)) {
        return true;
    }
    const clientUser = (req.session && req.session.clientUser) || req.currentUser;
    if (clientUser && booking.user_id != null && Number(booking.user_id) === Number(clientUser.id)) {
        return true;
    }
    return false;
}

async function applyVnpayOutcome(booking, verified) {
    if (verified.isSuccess) {
        const bankInfo = verified.vnp_BankCode
            ? `${verified.vnp_BankCode}${verified.vnp_CardType ? '/' + verified.vnp_CardType : ''}`
            : 'GATEWAY';
        const txNo = verified.vnp_TransactionNo || verified.vnp_TxnRef;
        const note = `Thanh toán VNPAY (${bankInfo}) • Mã GD: ${txNo}`;
        await Booking.confirmGatewayPayment(booking.id, note);
        return;
    }

    const failNote = `Thanh toán VNPAY không thành công (Mã ${verified.vnp_ResponseCode}): ${verified.message}`;
    await Booking.failGatewayPayment(booking.id, failNote);
}

class BookingController {
    // 1. Sơ đồ chọn ghế ngồi trực quan theo phòng
    static async selectSeats(req, res) {
        try {
            const showtimeId = req.params.showtimeId;
            const showtime = await Showtime.findById(showtimeId);

            if (!showtime || showtime.status !== 'scheduled' || new Date(showtime.start_time) <= new Date()) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Suất Chiếu',
                    message: 'Suất chiếu này đã qua giờ chiếu hoặc đã bị hủy.'
                });
            }

            // Lấy danh sách ghế cùng trạng thái (available, booked, locked, selected)
            const seats = await Seat.getSeatsWithStatusForShowtime(showtimeId, req.sessionID);

            // Nhóm các ghế theo từng hàng (A, B, C, ...)
            const seatsByRow = {};
            seats.forEach(s => {
                if (!seatsByRow[s.seat_row]) {
                    seatsByRow[s.seat_row] = [];
                }
                seatsByRow[s.seat_row].push(s);
            });

            const breadcrumbs = [
                { label: 'Phim', url: '/movies' },
                { label: showtime.movie_title, url: `/movies/${showtime.movie_id}` },
                { label: 'Chọn Ghế' }
            ];

            res.render('client/select-seats', {
                title: `Chọn Ghế - ${showtime.movie_title}`,
                showtime,
                seatsByRow,
                rows: Object.keys(seatsByRow),
                sessionId: req.sessionID,
                breadcrumbs
            });
        } catch (err) {
            console.error('Lỗi chọn ghế:', err);
            res.status(500).render('client/404', {
                title: '500 - Lỗi',
                message: 'Không thể tải sơ đồ phòng chiếu: ' + err.message
            });
        }
    }

    // 2. API Khóa giữ ghế tạm thời (5 phút) để tránh Race condition
    static async apiLockSeats(req, res) {
        try {
            const { showtimeId, seatIds } = req.body;

            if (!showtimeId || !seatIds || !Array.isArray(seatIds) || seatIds.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Vui lòng chọn ít nhất 1 ghế!'
                });
            }

            if (seatIds.length > 8) {
                return res.status(400).json({
                    success: false,
                    message: 'Mỗi lần đặt vé chỉ được chọn tối đa 8 ghế để tránh chiếm dụng chỗ!'
                });
            }

            const showtime = await Showtime.findById(showtimeId);
            if (!showtime || showtime.status !== 'scheduled' || new Date(showtime.start_time) <= new Date()) {
                return res.status(400).json({
                    success: false,
                    message: 'Suất chiếu này đã qua giờ chiếu hoặc đã bị hủy!'
                });
            }

            const activeUser = req.currentUser || req.session.clientUser || req.session.user || null;
            const result = await SeatLock.lockSeats({
                showtimeId: Number(showtimeId),
                seatIds: seatIds.map(Number),
                sessionId: req.sessionID,
                userId: activeUser ? activeUser.id : null,
                minutes: 5
            });

            if (!result.success) {
                return res.status(409).json(result); // 409 Conflict
            }

            // Lưu danh sách ghế đã chọn vào session để chuyển tiếp các bước sau
            req.session.bookingData = {
                showtimeId: Number(showtimeId),
                seatIds: seatIds.map(Number),
                lockExpiresAt: result.expiresAt
            };

            return req.session.save((err) => {
                if (err) console.error('Session save error:', err);
                return res.json({
                    success: true,
                    message: 'Đã giữ ghế tạm thời trong 5 phút!',
                    expiresAt: result.expiresAt
                });
            });
        } catch (err) {
            console.error('Lỗi khóa ghế:', err);
            return res.status(500).json({ success: false, message: 'Lỗi khóa ghế: ' + err.message });
        }
    }

    // 3. Chọn Combo bắp nước
    static async selectCombos(req, res) {
        try {
            const showtimeId = req.params.showtimeId;
            const showtime = await Showtime.findById(showtimeId);
            const bookingData = req.session.bookingData;

            if (!showtime || !bookingData || Number(bookingData.showtimeId) !== Number(showtimeId)) {
                return res.redirect(`/booking/seats/${showtimeId}`);
            }

            // Lấy chi tiết các ghế đã chọn
            const allSeats = await Seat.getSeatsWithStatusForShowtime(showtimeId, req.sessionID);
            const selectedSeats = allSeats.filter(s => bookingData.seatIds.includes(s.id));
            const combos = await Combo.getAllActive();

            res.render('client/select-combos', {
                title: `Chọn Bắp Nước - ${showtime.movie_title}`,
                showtime,
                selectedSeats,
                combos
            });
        } catch (err) {
            console.error('Lỗi chọn combo:', err);
            res.redirect(`/booking/seats/${req.params.showtimeId}`);
        }
    }

    // Lưu combo vào session và chuyển sang thanh toán
    static saveCombosAndProceed(req, res) {
        const showtimeId = req.params.showtimeId;
        let combos = [];
        if (req.body.combos) {
            try {
                const parsed = typeof req.body.combos === 'string' ? JSON.parse(req.body.combos) : req.body.combos;
                if (Array.isArray(parsed)) {
                    combos = parsed
                        .map(c => ({
                            id: parseInt(c && c.id, 10),
                            quantity: parseInt(c && c.quantity, 10)
                        }))
                        .filter(c => Number.isInteger(c.id) && c.id > 0 && Number.isInteger(c.quantity) && c.quantity >= 1 && c.quantity <= 50);
                }
            } catch (e) {
                combos = [];
            }
        }

        if (req.session.bookingData) {
            req.session.bookingData.combos = combos;
        }

        res.redirect(`/booking/checkout/${showtimeId}`);
    }

    // 4. Trang Thanh toán vé & Đếm ngược 5 phút
    static async checkout(req, res) {
        try {
            const showtimeId = req.params.showtimeId;
            const showtime = await Showtime.findById(showtimeId);
            const bookingData = req.session.bookingData;

            if (!showtime || !bookingData || Number(bookingData.showtimeId) !== Number(showtimeId)) {
                return res.redirect(`/booking/seats/${showtimeId}`);
            }

            // Kiểm tra xem ghế đã bị hết hạn giữ chỗ chưa
            const now = new Date();
            const lockExpiry = new Date(bookingData.lockExpiresAt);
            if (now > lockExpiry) {
                delete req.session.bookingData;
                return res.redirect(`/booking/seats/${showtimeId}?error=` + encodeURIComponent('Thời gian giữ ghế (5 phút) đã hết! Vui lòng chọn lại ghế.'));
            }

            const remainingSeconds = Math.max(0, Math.floor((lockExpiry.getTime() - now.getTime()) / 1000));

            // Lấy thông tin chi tiết các ghế
            const allSeats = await Seat.getSeatsWithStatusForShowtime(showtimeId, req.sessionID);
            const selectedSeats = allSeats.filter(s => bookingData.seatIds.includes(s.id));
            const seatTotal = selectedSeats.reduce((sum, s) => sum + s.calculated_price, 0);

            // Lấy thông tin combo
            const selectedCombos = [];
            let comboTotal = 0;
            if (bookingData.combos && Array.isArray(bookingData.combos)) {
                for (const c of bookingData.combos) {
                    if (c.quantity > 0) {
                        const comboObj = await Combo.findById(c.id);
                        if (comboObj) {
                            const total = comboObj.price * c.quantity;
                            comboTotal += total;
                            selectedCombos.push({
                                id: comboObj.id,
                                name: comboObj.name,
                                price: comboObj.price,
                                quantity: c.quantity,
                                total
                            });
                        }
                    }
                }
            }

            const grandTotal = seatTotal + comboTotal;
            const paymentSettings = await getSystemSettings();
            const paymentMethods = getEnabledPaymentMethods(paymentSettings);
            const vnpayConfig = vnpayService.resolveVnpayConfig(paymentSettings, req);
            const activeUser = req.currentUser || req.session.clientUser || req.session.user || null;
            const transferMemo = `DATVE ${showtime.id} ${(activeUser && activeUser.phone ? activeUser.phone : '')}`.trim();

            // Tạo QR code cục bộ cho VNPAY, MoMo để hiển thị sắc nét kể cả offline
            const [vnpayQrData, momoQrData] = await Promise.all([
                QRCode.toDataURL(`VNPAY|TMN:${vnpayConfig.tmnCode}|AMT:${grandTotal}|INFO:${transferMemo}`, { width: 220, margin: 2 }),
                QRCode.toDataURL(`2|99|${paymentSettings.payment_momo_phone}|${paymentSettings.payment_momo_owner}||0|0|${grandTotal}|${transferMemo}|transfer_myqr`, { width: 220, margin: 2 })
            ]);

            const breadcrumbs = [
                { label: 'Phim', url: '/movies' },
                { label: showtime.movie_title, url: `/movies/${showtime.movie_id}` },
                { label: 'Thanh Toán Vé' }
            ];

            res.render('client/checkout', {
                title: `Thanh Toán Vé - ${showtime.movie_title}`,
                showtime,
                selectedSeats,
                seatTotal,
                selectedCombos,
                comboTotal,
                grandTotal,
                remainingSeconds,
                paymentSettings,
                paymentMethods,
                vnpayInfo: {
                    tmnCode: vnpayConfig.tmnCode,
                    hasRealCredentials: vnpayConfig.hasRealCredentials,
                    vnpUrl: vnpayConfig.vnpUrl
                },
                transferMemo,
                paymentQrs: {
                    vnpay: vnpayQrData,
                    momo: momoQrData
                },
                error: req.query.error || null,
                currentUser: activeUser,
                breadcrumbs
            });
        } catch (err) {
            console.error('Lỗi checkout:', err);
            res.redirect(`/booking/seats/${req.params.showtimeId}`);
        }
    }

    // 5. Xử lý Thanh toán vé:
    // - VNPAY: Chuyển hướng sang cổng VNPAY Sandbox, tự động xác nhận qua ReturnURL/IPN
    // - MoMo, VietQR ngân hàng, Thẻ, Tiền mặt: Chờ Admin ấn 'Đã nhận tiền' -> 'pending'
    static async processPayment(req, res) {
        const {
            showtime_id,
            customer_name,
            customer_email,
            customer_phone,
            payment_method,
            vnpay_bank,
            card_type,
            card_number,
            card_holder,
            wallet_ref
        } = req.body;

        const bookingData = req.session.bookingData;
        if (!bookingData || Number(bookingData.showtimeId) !== Number(showtime_id)) {
            const recentOrder = req.session.lastCreatedBooking;
            if (recentOrder && Number(recentOrder.showtimeId) === Number(showtime_id) && (Date.now() - recentOrder.createdAt) < 120000) {
                if (recentOrder.paymentMethod === 'vnpay') {
                    return res.redirect(`/booking/vnpay-retry/${recentOrder.bookingCode}`);
                }
                return res.redirect(`/booking/success/${recentOrder.bookingCode}`);
            }
            return res.redirect('/');
        }

        const showtime = await Showtime.findById(showtime_id);
        if (!showtime || showtime.status !== 'scheduled' || new Date(showtime.start_time) <= new Date()) {
            delete req.session.bookingData;
            return res.redirect(showtime ? `/movies/${showtime.movie_id}` : '/');
        }

        // Kiểm tra hết hạn giữ ghế
        const now = new Date();
        if (now > new Date(bookingData.lockExpiresAt)) {
            delete req.session.bookingData;
            return res.redirect(`/booking/seats/${showtime_id}?error=` + encodeURIComponent('Thời gian giữ chỗ đã hết! Vui lòng đặt lại.'));
        }

        const activeUser = req.currentUser || req.session.clientUser || req.session.user || null;
        const paymentSettings = await getSystemSettings();
        const enabledMethods = getEnabledPaymentMethods(paymentSettings).map(m => m.id);
        const selectedMethod = enabledMethods.includes(payment_method) ? payment_method : (enabledMethods[0] || 'vnpay');
        const isVnpayGateway = selectedMethod === 'vnpay';
        const isImmediateAuto = !isVnpayGateway && isAutoPaymentMethod(selectedMethod);

        // Ghi chú thanh toán an toàn (không lưu số thẻ đầy đủ hoặc CVV)
        let paymentNote = null;
        if (isVnpayGateway) {
            paymentNote = `Đang chờ thanh toán qua cổng VNPAY${vnpay_bank ? ' (' + String(vnpay_bank).trim() + ')' : ''}`;
        } else if (selectedMethod === 'momo') {
            const ref = wallet_ref ? String(wallet_ref).trim() : '';
            paymentNote = `Ví MoMo (${paymentSettings.payment_momo_phone || ''})${ref ? ' • Mã GD: ' + ref : ''}`;
        } else if (selectedMethod === 'card') {
            const digits = String(card_number || '').replace(/\D/g, '');
            const last4 = digits.length >= 4 ? digits.slice(-4) : '****';
            paymentNote = `Thẻ ${(card_type || 'VISA').toUpperCase()} •••• ${last4}${card_holder ? ' (' + String(card_holder).trim().toUpperCase() + ')' : ''}`;
        } else if (selectedMethod === 'mbbank_qr') {
            paymentNote = `VietQR ${paymentSettings.payment_bank_code || 'MB'} - ${paymentSettings.payment_bank_account || ''}`;
        } else if (selectedMethod === 'cash') {
            paymentNote = 'Thanh toán tiền mặt tại quầy vé';
        }

        // Chuẩn bị dữ liệu ghế
        const allSeats = await Seat.getSeatsWithStatusForShowtime(showtime_id, req.sessionID);
        const selectedSeats = allSeats
            .filter(s => bookingData.seatIds.includes(s.id))
            .map(s => ({
                id: s.id,
                seat_code: s.seat_code,
                price: s.calculated_price
            }));

        if (selectedSeats.length === 0) {
            delete req.session.bookingData;
            return res.redirect(`/booking/seats/${showtime_id}?error=` + encodeURIComponent('Không tìm thấy thông tin ghế đã chọn. Vui lòng chọn lại ghế!'));
        }

        // Chuẩn bị dữ liệu combo
        const comboList = [];
        if (bookingData.combos && Array.isArray(bookingData.combos)) {
            for (const c of bookingData.combos) {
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
        }

        try {
            const result = await Booking.createBooking({
                userId: activeUser ? activeUser.id : null,
                customerName: customer_name || (activeUser ? activeUser.full_name : 'Khách hàng'),
                customerEmail: customer_email || (activeUser ? activeUser.email : 'guest@cinema.com'),
                customerPhone: customer_phone || (activeUser ? activeUser.phone : ''),
                showtimeId: Number(showtime_id),
                seats: selectedSeats,
                combos: comboList,
                paymentMethod: selectedMethod,
                bookingType: 'online',
                paymentStatus: isImmediateAuto ? 'paid' : 'pending',
                bookingStatus: isImmediateAuto ? 'confirmed' : 'pending',
                paymentNote,
                sessionId: req.sessionID
            });

            // Xóa session đặt vé tạm và ghi nhận đơn vừa tạo để chống nhảy về trang chủ nếu double-submit
            delete req.session.bookingData;
            req.session.lastCreatedBooking = {
                bookingCode: result.bookingCode,
                showtimeId: Number(showtime_id),
                paymentMethod: selectedMethod,
                createdAt: Date.now()
            };
            if (typeof req.session.save === 'function') {
                await new Promise((resolve) => req.session.save(() => resolve()));
            }

            if (isVnpayGateway) {
                const bankParam = vnpay_bank ? `?bank=${encodeURIComponent(String(vnpay_bank).trim())}` : '';
                return res.redirect(`/booking/vnpay-retry/${result.bookingCode}${bankParam}`);
            }

            return res.redirect(`/booking/success/${result.bookingCode}`);
        } catch (err) {
            console.error('Lỗi khi thanh toán booking:', err);
            const errMsg = err && err.message && err.message.includes('ghế')
                ? err.message
                : 'Có lỗi xảy ra trong quá trình thanh toán! Vui lòng thử lại.';
            return res.redirect(`/booking/checkout/${showtime_id}?error=` + encodeURIComponent(errMsg));
        }
    }

    // 5b. Thanh toán lại qua cổng VNPAY cho đơn đang ở trạng thái pending
    static async vnpayRetry(req, res) {
        try {
            const booking = await Booking.findByCode(req.params.bookingCode);
            if (!booking || !canAccessBooking(req, booking)) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Đơn Hàng',
                    message: 'Không tìm thấy đơn đặt vé hoặc bạn không có quyền truy cập.'
                });
            }

            if (booking.payment_method !== 'vnpay' || booking.payment_status !== 'pending' || booking.booking_status === 'cancelled') {
                return res.redirect(`/booking/success/${booking.booking_code}`);
            }

            const paymentSettings = await getSystemSettings();
            const vnpayConfig = vnpayService.resolveVnpayConfig(paymentSettings, req);
            const selectedBank = String((req.query && req.query.bank) || '').trim();
            if (vnpayConfig.hasRealCredentials) {
                const paymentUrl = vnpayService.createPaymentUrl({
                    tmnCode: vnpayConfig.tmnCode,
                    hashSecret: vnpayConfig.hashSecret,
                    vnpUrl: vnpayConfig.vnpUrl,
                    returnUrl: vnpayConfig.returnUrl,
                    amount: booking.total_amount,
                    bookingCode: booking.booking_code,
                    orderInfo: `Thanh toan ve xem phim ${booking.booking_code}`,
                    bankCode: selectedBank,
                    ipAddr: vnpayService.getClientIp(req),
                    locale: 'vn'
                });
                return res.redirect(paymentUrl);
            }

            return res.redirect(`/booking/vnpay-sandbox-demo?bookingCode=${encodeURIComponent(booking.booking_code)}&bank=${encodeURIComponent(selectedBank)}`);
        } catch (err) {
            console.error('Lỗi vnpayRetry:', err);
            return res.redirect(`/booking/success/${req.params.bookingCode}?error=${encodeURIComponent('Không thể kết nối cổng VNPAY. Vui lòng thử lại!')}`);
        }
    }

    // 5c. Cổng mô phỏng VNPAY Sandbox cục bộ (chỉ dùng khi chưa cấu hình VNPAY_HASH_SECRET thật)
    static async vnpaySandboxDemo(req, res) {
        try {
            const paymentSettings = await getSystemSettings();
            const vnpayConfig = vnpayService.resolveVnpayConfig(paymentSettings, req);
            const bookingCode = String(req.query.bookingCode || '').trim();
            const booking = await Booking.findByCode(bookingCode);

            if (!booking || !canAccessBooking(req, booking)) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Giao Dịch',
                    message: 'Không tìm thấy đơn hàng VNPAY hoặc bạn không có quyền truy cập.'
                });
            }

            if (vnpayConfig.hasRealCredentials) {
                return res.redirect(`/booking/vnpay-retry/${booking.booking_code}`);
            }

            if (booking.payment_status !== 'pending' || booking.booking_status === 'cancelled') {
                return res.redirect(`/booking/success/${booking.booking_code}`);
            }

            return res.render('client/vnpay-sandbox-demo', {
                title: `VNPAY Sandbox - ${booking.booking_code}`,
                booking,
                tmnCode: vnpayConfig.tmnCode,
                returnUrl: vnpayConfig.returnUrl,
                selectedBank: String(req.query.bank || 'NCB').trim() || 'NCB'
            });
        } catch (err) {
            console.error('Lỗi vnpaySandboxDemo:', err);
            return res.redirect('/my-tickets');
        }
    }

    static async vnpaySandboxSubmit(req, res) {
        try {
            const paymentSettings = await getSystemSettings();
            const vnpayConfig = vnpayService.resolveVnpayConfig(paymentSettings, req);
            const bookingCode = String(req.body.booking_code || '').trim();
            const booking = await Booking.findByCode(bookingCode);

            if (!booking || !canAccessBooking(req, booking)) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Giao Dịch',
                    message: 'Không tìm thấy đơn hàng VNPAY.'
                });
            }

            if (vnpayConfig.hasRealCredentials) {
                return res.redirect(`/booking/vnpay-retry/${booking.booking_code}`);
            }

            const action = String(req.body.action || 'success');
            const responseCode = action === 'cancel' ? '24' : (action === 'fail' ? '51' : '00');
            const bankCode = String(req.body.bank_code || 'NCB').trim() || 'NCB';

            const queryStr = vnpayService.createSandboxReturnQuery({
                tmnCode: vnpayConfig.tmnCode,
                hashSecret: vnpayConfig.effectiveSecret,
                bookingCode: booking.booking_code,
                amount: booking.total_amount,
                bankCode,
                responseCode
            });

            return res.redirect(`/booking/vnpay-return?${queryStr}`);
        } catch (err) {
            console.error('Lỗi vnpaySandboxSubmit:', err);
            return res.redirect('/my-tickets');
        }
    }

    // 5d. ReturnURL: VNPAY chuyển hướng khách hàng về sau khi thanh toán
    static async vnpayReturn(req, res) {
        try {
            const paymentSettings = await getSystemSettings();
            const vnpayConfig = vnpayService.resolveVnpayConfig(paymentSettings, req);
            const verified = vnpayService.verifyReturnParams(req.query, vnpayConfig.effectiveSecret);

            if (!verified.isValidSignature) {
                return res.status(400).render('client/404', {
                    title: 'Lỗi Xác Thực VNPAY (Invalid Checksum)',
                    message: 'Chữ ký bảo mật HMAC-SHA512 từ VNPAY không hợp lệ hoặc dữ liệu đã bị thay đổi trên đường truyền.'
                });
            }

            const booking = await Booking.findByCode(verified.vnp_TxnRef);
            if (!booking) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Đơn Hàng',
                    message: `Không tìm thấy mã đơn hàng ${verified.vnp_TxnRef} trong hệ thống.`
                });
            }

            const expectedVnpAmount = Math.round(Number(booking.total_amount) * 100);
            if (expectedVnpAmount !== Number(verified.vnp_Amount)) {
                return res.status(400).render('client/404', {
                    title: 'Sai Lệch Số Tiền Thanh Toán',
                    message: 'Số tiền trả về từ cổng VNPAY không khớp với tổng giá trị đơn vé.'
                });
            }

            if (booking.payment_status === 'pending' && booking.booking_status !== 'cancelled') {
                await applyVnpayOutcome(booking, verified);
            }

            return res.redirect(`/booking/success/${booking.booking_code}?vnpay=${verified.isSuccess ? 'success' : 'failed'}`);
        } catch (err) {
            console.error('Lỗi vnpayReturn:', err);
            return res.status(500).render('client/404', {
                title: 'Lỗi Xử Lý Kết Quả VNPAY',
                message: isProd
                    ? 'Có lỗi xảy ra khi xác nhận giao dịch VNPAY. Vui lòng kiểm tra lại mục Vé Đã Mua.'
                    : 'Lỗi xử lý VNPAY Return: ' + err.message
            });
        }
    }

    // 5e. IPN URL: Server-to-Server webhook từ VNPAY (chuẩn RspCode v2.1.0)
    static async vnpayIpn(req, res) {
        try {
            const paymentSettings = await getSystemSettings();
            const vnpayConfig = vnpayService.resolveVnpayConfig(paymentSettings, req);
            const verified = vnpayService.verifyReturnParams(req.query, vnpayConfig.effectiveSecret);

            if (!verified.isValidSignature) {
                return res.json({ RspCode: '97', Message: 'Checksum failed' });
            }

            const booking = await Booking.findByCode(verified.vnp_TxnRef);
            if (!booking) {
                return res.json({ RspCode: '01', Message: 'Order not found' });
            }

            const expectedVnpAmount = Math.round(Number(booking.total_amount) * 100);
            if (expectedVnpAmount !== Number(verified.vnp_Amount)) {
                return res.json({ RspCode: '04', Message: 'Invalid amount' });
            }

            if (booking.payment_status !== 'pending' || booking.booking_status === 'cancelled') {
                return res.json({ RspCode: '02', Message: 'This order has been updated to the payment status' });
            }

            await applyVnpayOutcome(booking, verified);

            return res.json({ RspCode: '00', Message: 'Confirm Success' });
        } catch (err) {
            console.error('Lỗi vnpayIpn:', err);
            return res.json({ RspCode: '99', Message: 'Unknown error' });
        }
    }

    // 6. Vé điện tử & Hiển thị mã QR Code
    static async ticketSuccess(req, res) {
        try {
            if (!hasAnyLogin(req)) {
                req.session.returnTo = req.originalUrl;
                return res.redirect('/auth/login?redirect=' + encodeURIComponent(req.originalUrl));
            }

            const bookingCode = req.params.bookingCode;
            const booking = await Booking.findByCode(bookingCode);

            if (!booking) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Vé',
                    message: 'Không tìm thấy thông tin đơn đặt vé!'
                });
            }

            if (!canAccessBooking(req, booking)) {
                return res.status(403).render('auth/forbidden', {
                    title: '403 - Không Có Quyền Truy Cập',
                    message: 'Bạn không có quyền xem thông tin đơn vé này!'
                });
            }

            const tickets = await Booking.getTicketsByBookingId(booking.id);
            const combos = await Booking.getCombosByBookingId(booking.id);
            const paymentSettings = await getSystemSettings();

            res.render('client/ticket-success', {
                title: `Vé Điện Tử - Mã Đơn ${booking.booking_code}`,
                booking,
                tickets,
                combos,
                paymentSettings,
                vnpayResult: req.query.vnpay || null
            });
        } catch (err) {
            console.error('Lỗi vé điện tử:', err);
            res.status(500).render('client/404', {
                title: '500 - Lỗi',
                message: isProd
                    ? 'Không thể tải thông tin vé lúc này. Vui lòng thử lại sau!'
                    : 'Không thể xem vé: ' + err.message
            });
        }
    }

    // 7. Lịch sử đặt vé cá nhân của khách hàng
    static async myTickets(req, res) {
        try {
            const activeUser = req.currentUser || req.session.clientUser || req.session.user;
            const userId = activeUser.id;
            const bookings = await Booking.getByUserId(userId);

            res.render('client/my-tickets', {
                title: 'Lịch Sử Đặt Vé Của Tôi',
                bookings,
                breadcrumbs: [
                    { label: 'Tài Khoản' },
                    { label: 'Vé Đã Mua' }
                ]
            });
        } catch (err) {
            console.error('Lỗi lịch sử vé:', err);
            res.redirect('/');
        }
    }

    // 8. API JSON kiểm tra trạng thái đơn hàng thời gian thực (cho Client không cần reload)
    static async apiBookingStatus(req, res) {
        try {
            if (!hasAnyLogin(req)) {
                return res.status(401).json({ success: false, message: 'Vui lòng đăng nhập!' });
            }
            const booking = await Booking.findByCode(req.params.bookingCode);
            if (!booking) {
                return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng!' });
            }
            if (!canAccessBooking(req, booking)) {
                return res.status(403).json({ success: false, message: 'Không có quyền truy cập đơn hàng này!' });
            }
            return res.json({
                success: true,
                booking_code: booking.booking_code,
                payment_status: booking.payment_status,
                booking_status: booking.booking_status,
                total_amount: booking.total_amount,
                payment_note: booking.payment_note || '',
                confirmed_at: booking.confirmed_at || null,
                confirmed_by_name: booking.confirmed_by_name || null
            });
        } catch (err) {
            console.error('Lỗi apiBookingStatus:', err);
            return res.status(500).json({
                success: false,
                message: isProd ? 'Không thể kiểm tra trạng thái đơn hàng!' : err.message
            });
        }
    }

    // 9. SSE Stream thời gian thực cho trang chi tiết vé (/booking/success/:bookingCode)
    static async apiBookingStream(req, res) {
        if (!hasAnyLogin(req)) {
            return res.status(401).end();
        }
        const targetCode = req.params.bookingCode;
        try {
            const booking = await Booking.findByCode(targetCode);
            if (!booking) {
                return res.status(404).end();
            }
            if (!canAccessBooking(req, booking)) {
                return res.status(403).end();
            }
        } catch (err) {
            return res.status(500).end();
        }

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        res.write(`data: ${JSON.stringify({ type: 'connected', bookingCode: targetCode })}\n\n`);

        const onChange = (payload) => {
            if (payload && payload.bookingCode === targetCode) {
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
            }
        };
        bookingEvents.on('booking_change', onChange);

        const heartbeat = setInterval(() => {
            res.write(': ping\n\n');
        }, 25000);

        req.on('close', () => {
            clearInterval(heartbeat);
            bookingEvents.off('booking_change', onChange);
        });
    }

    // 10. API JSON & SSE Stream cập nhật danh sách vé của tôi (/my-tickets) không cần reload
    static async apiMyTicketsStatus(req, res) {
        try {
            const activeUser = req.currentUser || req.session.clientUser;
            if (!activeUser) return res.status(401).json({ success: false });
            const bookings = await Booking.getByUserId(activeUser.id);
            return res.json({
                success: true,
                bookings: bookings.map(b => ({
                    id: b.id,
                    booking_code: b.booking_code,
                    payment_status: b.payment_status,
                    booking_status: b.booking_status
                }))
            });
        } catch (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
    }

    static apiMyTicketsStream(req, res) {
        const activeUser = req.currentUser || req.session.clientUser;
        if (!activeUser) return res.status(401).end();

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

        const onChange = (payload) => {
            if (payload && (!payload.userId || Number(payload.userId) === Number(activeUser.id))) {
                res.write(`data: ${JSON.stringify(payload)}\n\n`);
            }
        };
        bookingEvents.on('booking_change', onChange);

        const heartbeat = setInterval(() => {
            res.write(': ping\n\n');
        }, 25000);

        req.on('close', () => {
            clearInterval(heartbeat);
            bookingEvents.off('booking_change', onChange);
        });
    }
}

module.exports = BookingController;
