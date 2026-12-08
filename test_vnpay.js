const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const vnpayService = require('./services/vnpayService');
const Booking = require('./models/Booking');
const Showtime = require('./models/Showtime');
const Seat = require('./models/Seat');
const BookingController = require('./controllers/BookingController');
const paymentConfig = require('./services/paymentConfig');

function createMockRes() {
    return {
        statusCode: 200,
        redirectUrl: null,
        jsonBody: null,
        renderedView: null,
        renderedData: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        redirect(url) {
            this.redirectUrl = url;
            return this;
        },
        json(body) {
            this.jsonBody = body;
            return this;
        },
        render(view, data) {
            this.renderedView = view;
            this.renderedData = data;
            return this;
        }
    };
}

async function runTests() {
    let passed = 0;

    console.log('=== KIỂM THỬ TÍCH HỢP VNPAY SANDBOX v2.1.0 ===\n');

    // 1. Kiểm thử sortObject & encode chuẩn VNPay
    {
        const sorted = vnpayService.sortObject({
            vnp_Version: '2.1.0',
            vnp_OrderInfo: 'Thanh toan ve A1',
            vnp_Amount: 15000000
        });
        const keys = Object.keys(sorted);
        assert.deepStrictEqual(keys, ['vnp_Amount', 'vnp_OrderInfo', 'vnp_Version']);
        assert.strictEqual(sorted.vnp_OrderInfo, 'Thanh+toan+ve+A1');
        console.log('  [PASS] TC01: sortObject sắp xếp alphabet và mã hóa khoảng trắng thành +');
        passed++;
    }

    // 2. Kiểm thử formatVnpDate theo GMT+7
    {
        const utcDate = new Date('2026-12-08T12:30:45.000Z'); // 19:30:45 tại Việt Nam
        assert.strictEqual(vnpayService.formatVnpDate(utcDate), '20261208193045');
        console.log('  [PASS] TC02: formatVnpDate định dạng đúng múi giờ GMT+7 (yyyyMMddHHmmss)');
        passed++;
    }

    // 3. Kiểm thử getClientIp chuẩn hóa IPv6 loopback
    {
        assert.strictEqual(vnpayService.getClientIp({ ip: '::1', headers: {} }), '127.0.0.1');
        assert.strictEqual(vnpayService.getClientIp({ ip: '::ffff:192.168.1.50', headers: {} }), '192.168.1.50');
        assert.strictEqual(vnpayService.getClientIp({ headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' } }), '203.0.113.10');
        console.log('  [PASS] TC03: getClientIp chuẩn hóa IPv4/IPv6 chính xác');
        passed++;
    }

    // 4. Kiểm thử tạo URL thanh toán VNPay v2.1.0 & xác thực chữ ký HMAC-SHA512
    {
        const secret = 'TEST_VNPAY_SECRET_KEY_123456';
        const paymentUrl = vnpayService.createPaymentUrl({
            tmnCode: '2QXUI4J4',
            hashSecret: secret,
            returnUrl: 'http://localhost:3000/booking/vnpay-return',
            amount: 180000,
            bookingCode: 'BKG-20261208-ABCD1234',
            orderInfo: 'Thanh toán vé xem phim BKG-20261208-ABCD1234',
            bankCode: 'NCB',
            ipAddr: '127.0.0.1'
        });

        const parsed = new URL(paymentUrl);
        assert.strictEqual(parsed.origin + parsed.pathname, 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html');
        assert.strictEqual(parsed.searchParams.get('vnp_Version'), '2.1.0');
        assert.strictEqual(parsed.searchParams.get('vnp_Command'), 'pay');
        assert.strictEqual(parsed.searchParams.get('vnp_TmnCode'), '2QXUI4J4');
        assert.strictEqual(parsed.searchParams.get('vnp_Amount'), '18000000');
        assert.strictEqual(parsed.searchParams.get('vnp_BankCode'), 'NCB');
        assert.strictEqual(parsed.searchParams.get('vnp_TxnRef'), 'BKG-20261208-ABCD1234');
        assert.ok(parsed.searchParams.get('vnp_SecureHash').length === 128, 'HMAC-SHA512 hex phải dài 128 ký tự');

        // Xác thực chữ ký khi VNPay trả về
        const returnQueryStr = vnpayService.createSandboxReturnQuery({
            tmnCode: '2QXUI4J4',
            hashSecret: secret,
            bookingCode: 'BKG-20261208-ABCD1234',
            amount: 180000,
            bankCode: 'NCB',
            responseCode: '00',
            transactionNo: '14123456'
        });
        const returnQueryObj = Object.fromEntries(new URLSearchParams(returnQueryStr).entries());
        const verified = vnpayService.verifyReturnParams(returnQueryObj, secret);
        assert.strictEqual(verified.isValidSignature, true);
        assert.strictEqual(verified.isSuccess, true);
        assert.strictEqual(verified.vnp_Amount, 18000000);
        assert.strictEqual(verified.vnp_TransactionNo, '14123456');

        // Giả mạo số tiền -> Checksum phải thất bại
        const tampered = { ...returnQueryObj, vnp_Amount: '10000' };
        const tamperedVerified = vnpayService.verifyReturnParams(tampered, secret);
        assert.strictEqual(tamperedVerified.isValidSignature, false);
        assert.strictEqual(tamperedVerified.isSuccess, false);

        // Giao dịch bị hủy (Mã 24) -> Chữ ký hợp lệ nhưng isSuccess = false
        const cancelQueryStr = vnpayService.createSandboxReturnQuery({
            tmnCode: '2QXUI4J4',
            hashSecret: secret,
            bookingCode: 'BKG-20261208-ABCD1234',
            amount: 180000,
            bankCode: 'NCB',
            responseCode: '24'
        });
        const cancelObj = Object.fromEntries(new URLSearchParams(cancelQueryStr).entries());
        const cancelVerified = vnpayService.verifyReturnParams(cancelObj, secret);
        assert.strictEqual(cancelVerified.isValidSignature, true);
        assert.strictEqual(cancelVerified.isSuccess, false);
        assert.strictEqual(cancelVerified.vnp_ResponseCode, '24');

        console.log('  [PASS] TC04: createPaymentUrl và verifyReturnParams (hợp lệ / giả mạo / hủy giao dịch)');
        passed++;
    }

    // 5. Kiểm thử EJS templates biên dịch không lỗi cú pháp
    {
        const viewsToCheck = [
            'views/client/checkout.ejs',
            'views/client/ticket-success.ejs',
            'views/client/vnpay-sandbox-demo.ejs',
            'views/admin/settings.ejs'
        ];
        for (const relPath of viewsToCheck) {
            const absPath = path.join(__dirname, relPath);
            const src = fs.readFileSync(absPath, 'utf8');
            ejs.compile(src, { filename: absPath });
        }
        console.log('  [PASS] TC05: Tất cả EJS templates biên dịch hợp lệ');
        passed++;
    }

    // 6. Kiểm thử tích hợp Controller: processPayment, vnpayReturn, vnpayIpn (stub DB)
    const orig = {
        getSystemSettings: paymentConfig.getSystemSettings,
        findByCode: Booking.findByCode,
        createBooking: Booking.createBooking,
        confirmGatewayPayment: Booking.confirmGatewayPayment,
        failGatewayPayment: Booking.failGatewayPayment,
        showtimeFindById: Showtime.findById,
        getSeats: Seat.getSeatsWithStatusForShowtime
    };

    try {
        const mockSettings = { ...paymentConfig.DEFAULT_SETTINGS };
        const dbModule = require('./database/db');
        const origQuery = dbModule.query;
        dbModule.query = async (sql) => {
            if (String(sql).includes('system_settings')) {
                return Object.entries(mockSettings).map(([key, value]) => ({ key, value }));
            }
            return [];
        };

        // Test 6a: processPayment khi có VNPAY_TMN_CODE & VNPAY_HASH_SECRET thật -> redirect sandbox.vnpayment.vn
        process.env.VNPAY_TMN_CODE = '2QXUI4J4';
        process.env.VNPAY_HASH_SECRET = 'REAL_TEST_SECRET_KEY';
        process.env.VNPAY_URL = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';

        let createdBookingPayload = null;
        Showtime.findById = async () => ({
            id: 1,
            movie_id: 1,
            start_time: new Date(Date.now() + 3600 * 1000).toISOString(),
            status: 'scheduled'
        });
        Seat.getSeatsWithStatusForShowtime = async () => ([
            { id: 10, seat_code: 'A1', calculated_price: 90000 }
        ]);
        Booking.createBooking = async (payload) => {
            createdBookingPayload = payload;
            return { bookingId: 99, bookingCode: 'BKG-20261208-TEST99', totalAmount: 90000 };
        };

        const reqCheckout = {
            body: {
                showtime_id: '1',
                customer_name: 'Nguyen Van A',
                customer_email: 'a@example.com',
                customer_phone: '0912345678',
                payment_method: 'vnpay',
                vnpay_bank: 'NCB'
            },
            session: {
                bookingData: {
                    showtimeId: 1,
                    seatIds: [10],
                    combos: [],
                    lockExpiresAt: new Date(Date.now() + 300000).toISOString()
                }
            },
            sessionID: 'sess-123',
            protocol: 'http',
            headers: { host: 'localhost:3000' },
            get: (h) => (h.toLowerCase() === 'host' ? 'localhost:3000' : '')
        };
        const resCheckout = createMockRes();
        await BookingController.processPayment(reqCheckout, resCheckout);

        assert.strictEqual(createdBookingPayload.paymentStatus, 'pending');
        assert.strictEqual(createdBookingPayload.bookingStatus, 'pending');
        assert.strictEqual(resCheckout.redirectUrl, '/booking/vnpay-retry/BKG-20261208-TEST99?bank=NCB');
        assert.strictEqual(reqCheckout.session.bookingData, undefined);

        Booking.findByCode = async (code) => (code === 'BKG-20261208-TEST99'
            ? { id: 99, booking_code: code, total_amount: 90000, payment_method: 'vnpay', payment_status: 'pending', booking_status: 'pending' }
            : null);
        const resRetryLive = createMockRes();
        await BookingController.vnpayRetry({
            params: { bookingCode: 'BKG-20261208-TEST99' },
            query: { bank: 'NCB' },
            session: { adminUser: { role_name: 'admin' } },
            protocol: 'http',
            headers: { host: 'localhost:3000' },
            get: (h) => (h.toLowerCase() === 'host' ? 'localhost:3000' : '')
        }, resRetryLive);
        assert.ok(resRetryLive.redirectUrl.startsWith('https://sandbox.vnpayment.vn/paymentv2/vpcpay.html?'));
        console.log('  [PASS] TC06: processPayment -> /booking/vnpay-retry -> chuyển hướng sang VNPAY Sandbox');
        passed++;

        // Test 6b: vnpayRetry khi chưa có VNPAY_HASH_SECRET -> redirect sang cổng mô phỏng localhost
        delete process.env.VNPAY_HASH_SECRET;
        const resDemoRedirect = createMockRes();
        await BookingController.vnpayRetry({
            params: { bookingCode: 'BKG-20261208-TEST99' },
            query: { bank: 'NCB' },
            session: { adminUser: { role_name: 'admin' } },
            protocol: 'http',
            headers: { host: 'localhost:3000' },
            get: (h) => (h.toLowerCase() === 'host' ? 'localhost:3000' : '')
        }, resDemoRedirect);
        assert.ok(resDemoRedirect.redirectUrl.startsWith('/booking/vnpay-sandbox-demo?bookingCode=BKG-20261208-TEST99'));
        console.log('  [PASS] TC07: vnpayRetry chuyển sang /booking/vnpay-sandbox-demo khi chưa cấu hình HashSecret');
        passed++;

        // Test 6c: vnpayReturn xác thực chữ ký và cập nhật trạng thái đơn
        process.env.VNPAY_HASH_SECRET = 'REAL_TEST_SECRET_KEY';
        let confirmedId = null;
        let failedId = null;
        Booking.findByCode = async (code) => (code === 'BKG-20261208-TEST99'
            ? { id: 99, booking_code: code, total_amount: 90000, payment_status: 'pending', booking_status: 'pending' }
            : null);
        Booking.confirmGatewayPayment = async (id, note) => {
            confirmedId = { id, note };
            return { success: true };
        };
        Booking.failGatewayPayment = async (id, reason) => {
            failedId = { id, reason };
            return { success: true };
        };

        const validSuccessQuery = Object.fromEntries(new URLSearchParams(
            vnpayService.createSandboxReturnQuery({
                tmnCode: '2QXUI4J4',
                hashSecret: 'REAL_TEST_SECRET_KEY',
                bookingCode: 'BKG-20261208-TEST99',
                amount: 90000,
                bankCode: 'NCB',
                responseCode: '00',
                transactionNo: '14999888'
            })
        ).entries());

        const resReturnOk = createMockRes();
        await BookingController.vnpayReturn({ query: validSuccessQuery, headers: { host: 'localhost:3000' }, protocol: 'http' }, resReturnOk);
        assert.strictEqual(confirmedId.id, 99);
        assert.ok(confirmedId.note.includes('14999888'));
        assert.strictEqual(resReturnOk.redirectUrl, '/booking/success/BKG-20261208-TEST99?vnpay=success');

        // ReturnURL với chữ ký sai -> HTTP 400
        const resReturnBad = createMockRes();
        await BookingController.vnpayReturn({ query: { ...validSuccessQuery, vnp_SecureHash: 'bad' }, headers: { host: 'localhost:3000' }, protocol: 'http' }, resReturnBad);
        assert.strictEqual(resReturnBad.statusCode, 400);
        assert.strictEqual(resReturnBad.renderedView, 'client/404');
        console.log('  [PASS] TC08: vnpayReturn xác thực chữ ký, cập nhật đơn và chặn giả mạo checksum');
        passed++;

        // Test 6d: vnpayIpn trả đủ mã RspCode chuẩn VNPAY (97, 01, 04, 02, 00)
        const ipnBadChecksum = createMockRes();
        await BookingController.vnpayIpn({ query: { ...validSuccessQuery, vnp_SecureHash: 'invalid' }, headers: {} }, ipnBadChecksum);
        assert.strictEqual(ipnBadChecksum.jsonBody.RspCode, '97');

        const notFoundQuery = Object.fromEntries(new URLSearchParams(
            vnpayService.createSandboxReturnQuery({
                tmnCode: '2QXUI4J4',
                hashSecret: 'REAL_TEST_SECRET_KEY',
                bookingCode: 'BKG-MISSING',
                amount: 90000,
                responseCode: '00'
            })
        ).entries());
        const ipnNotFound = createMockRes();
        await BookingController.vnpayIpn({ query: notFoundQuery, headers: {} }, ipnNotFound);
        assert.strictEqual(ipnNotFound.jsonBody.RspCode, '01');

        const wrongAmtQuery = Object.fromEntries(new URLSearchParams(
            vnpayService.createSandboxReturnQuery({
                tmnCode: '2QXUI4J4',
                hashSecret: 'REAL_TEST_SECRET_KEY',
                bookingCode: 'BKG-20261208-TEST99',
                amount: 50000,
                responseCode: '00'
            })
        ).entries());
        const ipnWrongAmt = createMockRes();
        await BookingController.vnpayIpn({ query: wrongAmtQuery, headers: {} }, ipnWrongAmt);
        assert.strictEqual(ipnWrongAmt.jsonBody.RspCode, '04');

        const ipnSuccess = createMockRes();
        await BookingController.vnpayIpn({ query: validSuccessQuery, headers: {} }, ipnSuccess);
        assert.strictEqual(ipnSuccess.jsonBody.RspCode, '00');

        Booking.findByCode = async (code) => ({ id: 99, booking_code: code, total_amount: 90000, payment_status: 'paid', booking_status: 'confirmed' });
        const ipnAlready = createMockRes();
        await BookingController.vnpayIpn({ query: validSuccessQuery, headers: {} }, ipnAlready);
        assert.strictEqual(ipnAlready.jsonBody.RspCode, '02');

        // Test thất bại thanh toán -> failGatewayPayment được gọi
        Booking.findByCode = async (code) => ({ id: 100, booking_code: code, total_amount: 90000, payment_status: 'pending', booking_status: 'pending' });
        const failQuery = Object.fromEntries(new URLSearchParams(
            vnpayService.createSandboxReturnQuery({
                tmnCode: '2QXUI4J4',
                hashSecret: 'REAL_TEST_SECRET_KEY',
                bookingCode: 'BKG-20261208-TEST99',
                amount: 90000,
                responseCode: '24'
            })
        ).entries());
        const ipnFail = createMockRes();
        await BookingController.vnpayIpn({ query: failQuery, headers: {} }, ipnFail);
        assert.strictEqual(ipnFail.jsonBody.RspCode, '00');
        assert.strictEqual(failedId.id, 100);
        assert.ok(failedId.reason.includes('24'));

        console.log('  [PASS] TC09: vnpayIpn xử lý đầy đủ mã phản hồi chuẩn VNPAY (00, 01, 02, 04, 97)');
        passed++;

        dbModule.query = origQuery;
    } finally {
        delete process.env.VNPAY_TMN_CODE;
        delete process.env.VNPAY_HASH_SECRET;
        delete process.env.VNPAY_URL;
        paymentConfig.getSystemSettings = orig.getSystemSettings;
        Booking.findByCode = orig.findByCode;
        Booking.createBooking = orig.createBooking;
        Booking.confirmGatewayPayment = orig.confirmGatewayPayment;
        Booking.failGatewayPayment = orig.failGatewayPayment;
        Showtime.findById = orig.showtimeFindById;
        Seat.getSeatsWithStatusForShowtime = orig.getSeats;
    }

    console.log(`\n=== HOÀN TẤT: ${passed}/${passed} TEST CASES ĐẠT ===`);
    process.exit(0);
}

runTests().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});
