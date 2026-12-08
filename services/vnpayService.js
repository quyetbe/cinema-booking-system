const crypto = require('crypto');

const DEFAULT_VNPAY_URL = 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html';
const LOCAL_DEV_SECRET = 'CINESTAR_VNPAY_LOCAL_SANDBOX_SECRET';

const VNPAY_RESPONSE_MESSAGES = {
    '00': 'Giao dịch thanh toán thành công',
    '07': 'Trừ tiền thành công. Giao dịch bị nghi ngờ (liên quan tới lừa đảo, giao dịch bất thường)',
    '09': 'Thẻ/Tài khoản của khách hàng chưa đăng ký dịch vụ InternetBanking tại ngân hàng',
    '10': 'Khách hàng xác thực thông tin thẻ/tài khoản không đúng quá 3 lần',
    '11': 'Đã hết hạn chờ thanh toán. Xin quý khách vui lòng thực hiện lại giao dịch',
    '12': 'Thẻ/Tài khoản của khách hàng bị khóa',
    '13': 'Quý khách nhập sai mật khẩu xác thực giao dịch (OTP)',
    '24': 'Khách hàng đã hủy giao dịch thanh toán',
    '51': 'Tài khoản của quý khách không đủ số dư để thực hiện giao dịch',
    '65': 'Tài khoản của quý khách đã vượt quá hạn mức giao dịch trong ngày',
    '75': 'Ngân hàng thanh toán đang bảo trì',
    '79': 'Quý khách nhập sai mật khẩu thanh toán quá số lần quy định',
    '97': 'Chữ ký bảo mật (Checksum) không hợp lệ',
    '99': 'Giao dịch thất bại hoặc bị gián đoạn'
};

function getResponseMessage(code) {
    const key = String(code || '99').trim();
    return VNPAY_RESPONSE_MESSAGES[key] || `Giao dịch không thành công (Mã lỗi VNPAY: ${key})`;
}

/**
 * Sắp xếp tham số theo thứ tự alphabet và encode theo chuẩn VNPAY v2.1.0
 * (tương thích hoàn toàn với mẫu Node.js chính thức của VNPAY Sandbox).
 */
function sortObject(obj) {
    const sorted = {};
    const keys = [];

    for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            const val = obj[key];
            if (val !== undefined && val !== null && val !== '') {
                keys.push(encodeURIComponent(key));
            }
        }
    }

    keys.sort();

    for (let i = 0; i < keys.length; i++) {
        const encodedKey = keys[i];
        const rawKey = decodeURIComponent(encodedKey);
        const rawVal = Array.isArray(obj[rawKey]) ? obj[rawKey][0] : obj[rawKey];
        sorted[encodedKey] = encodeURIComponent(String(rawVal)).replace(/%20/g, '+');
    }

    return sorted;
}

function buildQueryString(sortedObj) {
    return Object.keys(sortedObj)
        .map((key) => `${key}=${sortedObj[key]}`)
        .join('&');
}

/**
 * Định dạng thời gian theo múi giờ Việt Nam (GMT+7 / Asia/Ho_Chi_Minh) dạng yyyyMMddHHmmss.
 */
function formatVnpDate(date = new Date()) {
    const vnTime = new Date(date.getTime() + 7 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return (
        vnTime.getUTCFullYear() +
        pad(vnTime.getUTCMonth() + 1) +
        pad(vnTime.getUTCDate()) +
        pad(vnTime.getUTCHours()) +
        pad(vnTime.getUTCMinutes()) +
        pad(vnTime.getUTCSeconds())
    );
}

function getClientIp(req) {
    const forwarded = req && req.headers && req.headers['x-forwarded-for'];
    let ip = forwarded
        ? String(forwarded).split(',')[0].trim()
        : ((req && (req.ip || (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress))) || '127.0.0.1');

    if (ip.startsWith('::ffff:')) {
        ip = ip.slice(7);
    }
    if (ip === '::1' || !ip) {
        ip = '127.0.0.1';
    }
    return ip;
}

function getBaseUrl(req) {
    if (!req) return `http://localhost:${process.env.PORT || 3000}`;
    const proto = (req.headers && req.headers['x-forwarded-proto'])
        ? String(req.headers['x-forwarded-proto']).split(',')[0].trim()
        : (req.protocol || 'http');
    const host = (req.headers && req.headers['x-forwarded-host'])
        || (typeof req.get === 'function' ? req.get('host') : null)
        || (req.headers && req.headers.host)
        || `localhost:${process.env.PORT || 3000}`;
    return `${proto}://${host}`;
}

function resolveVnpayConfig(settings = {}, req = null) {
    const tmnCode = String(process.env.VNPAY_TMN_CODE || settings.payment_vnpay_tmn || 'CINESTARVN01').trim();
    const hashSecret = String(process.env.VNPAY_HASH_SECRET || settings.payment_vnpay_hash_secret || '').trim();
    const vnpUrl = String(process.env.VNPAY_URL || settings.payment_vnpay_url || DEFAULT_VNPAY_URL).trim() || DEFAULT_VNPAY_URL;
    const explicitReturnUrl = String(process.env.VNPAY_RETURN_URL || settings.payment_vnpay_return_url || '').trim();
    const returnUrl = explicitReturnUrl || `${getBaseUrl(req)}/booking/vnpay-return`;
    const hasRealCredentials = Boolean(tmnCode && hashSecret);

    return {
        tmnCode,
        hashSecret,
        vnpUrl,
        returnUrl,
        hasRealCredentials,
        effectiveSecret: hasRealCredentials ? hashSecret : LOCAL_DEV_SECRET
    };
}

function signParams(params, secretKey) {
    const sortedParams = sortObject(params);
    const signData = buildQueryString(sortedParams);
    const secureHash = crypto
        .createHmac('sha512', String(secretKey || ''))
        .update(Buffer.from(signData, 'utf-8'))
        .digest('hex');

    return { sortedParams, signData, secureHash };
}

function toAsciiOrderInfo(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[đĐ]/g, 'd')
        .replace(/[^a-zA-Z0-9\s:._-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 255);
}

function createPaymentUrl({
    tmnCode,
    hashSecret,
    vnpUrl = DEFAULT_VNPAY_URL,
    returnUrl,
    amount,
    bookingCode,
    orderInfo,
    bankCode = '',
    ipAddr = '127.0.0.1',
    locale = 'vn',
    orderType = 'billpayment',
    createDate = new Date(),
    expireMinutes = 15
}) {
    if (!tmnCode || !hashSecret) {
        throw new Error('Thiếu cấu hình VNPAY (vnp_TmnCode hoặc vnp_HashSecret)');
    }
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        throw new Error('Số tiền thanh toán VNPAY không hợp lệ');
    }

    const expireDate = new Date(createDate.getTime() + expireMinutes * 60 * 1000);
    const vnpParams = {
        vnp_Version: '2.1.0',
        vnp_Command: 'pay',
        vnp_TmnCode: String(tmnCode).trim(),
        vnp_Locale: locale === 'en' ? 'en' : 'vn',
        vnp_CurrCode: 'VND',
        vnp_TxnRef: String(bookingCode).trim(),
        vnp_OrderInfo: toAsciiOrderInfo(orderInfo || `Thanh toan ve xem phim ${bookingCode}`),
        vnp_OrderType: orderType,
        vnp_Amount: Math.round(numericAmount * 100),
        vnp_ReturnUrl: String(returnUrl).trim(),
        vnp_IpAddr: String(ipAddr || '127.0.0.1').trim(),
        vnp_CreateDate: formatVnpDate(createDate),
        vnp_ExpireDate: formatVnpDate(expireDate)
    };

    const cleanBank = String(bankCode || '').trim();
    if (cleanBank && /^[A-Z0-9_]{2,20}$/i.test(cleanBank)) {
        vnpParams.vnp_BankCode = cleanBank.toUpperCase();
    }

    const { signData, secureHash } = signParams(vnpParams, hashSecret);
    return `${vnpUrl}?${signData}&vnp_SecureHash=${secureHash}`;
}

function verifyReturnParams(rawQuery = {}, secretKey) {
    const vnpParams = {};
    for (const key of Object.keys(rawQuery || {})) {
        if (key.startsWith('vnp_')) {
            const rawVal = Array.isArray(rawQuery[key]) ? rawQuery[key][0] : rawQuery[key];
            if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
                vnpParams[key] = String(rawVal);
            }
        }
    }

    const secureHash = String(vnpParams.vnp_SecureHash || '').trim();
    delete vnpParams.vnp_SecureHash;
    delete vnpParams.vnp_SecureHashType;

    let isValidSignature = false;
    if (secureHash && secretKey) {
        const { secureHash: expectedHash } = signParams(vnpParams, secretKey);
        const actualBuf = Buffer.from(secureHash.toLowerCase(), 'utf8');
        const expectedBuf = Buffer.from(expectedHash.toLowerCase(), 'utf8');
        if (actualBuf.length === expectedBuf.length) {
            isValidSignature = crypto.timingSafeEqual(actualBuf, expectedBuf);
        }
    }

    const responseCode = String(vnpParams.vnp_ResponseCode || '');
    const transactionStatus = String(vnpParams.vnp_TransactionStatus || '');
    const isSuccess = isValidSignature &&
        responseCode === '00' &&
        (!transactionStatus || transactionStatus === '00');

    return {
        isValidSignature,
        isSuccess,
        vnp_TxnRef: vnpParams.vnp_TxnRef || '',
        vnp_Amount: vnpParams.vnp_Amount ? Number(vnpParams.vnp_Amount) : 0,
        vnp_ResponseCode: responseCode,
        vnp_TransactionStatus: transactionStatus,
        vnp_TransactionNo: vnpParams.vnp_TransactionNo || '',
        vnp_BankCode: vnpParams.vnp_BankCode || '',
        vnp_CardType: vnpParams.vnp_CardType || '',
        vnp_PayDate: vnpParams.vnp_PayDate || '',
        vnp_OrderInfo: vnpParams.vnp_OrderInfo || '',
        message: isValidSignature ? getResponseMessage(responseCode) : getResponseMessage('97')
    };
}

function createSandboxReturnQuery({
    tmnCode,
    hashSecret,
    bookingCode,
    amount,
    bankCode = 'NCB',
    responseCode = '00',
    transactionNo = ''
}) {
    const now = new Date();
    const code = String(responseCode || '00');
    const params = {
        vnp_Amount: Math.round(Number(amount) * 100),
        vnp_BankCode: String(bankCode || 'NCB').trim().toUpperCase(),
        vnp_BankTranNo: `VNP${Date.now().toString().slice(-8)}`,
        vnp_CardType: bankCode === 'INTCARD' ? 'VISA' : (bankCode === 'VNPAYQR' ? 'QRCODE' : 'ATM'),
        vnp_OrderInfo: toAsciiOrderInfo(`Thanh toan ve xem phim ${bookingCode}`),
        vnp_PayDate: formatVnpDate(now),
        vnp_ResponseCode: code,
        vnp_TmnCode: String(tmnCode || 'CINESTARVN01').trim(),
        vnp_TransactionNo: transactionNo || (code === '00' ? String(Math.floor(14000000 + Math.random() * 900000)) : '0'),
        vnp_TransactionStatus: code === '00' ? '00' : '02',
        vnp_TxnRef: String(bookingCode).trim()
    };

    const { signData, secureHash } = signParams(params, hashSecret);
    return `${signData}&vnp_SecureHash=${secureHash}`;
}

module.exports = {
    DEFAULT_VNPAY_URL,
    LOCAL_DEV_SECRET,
    VNPAY_RESPONSE_MESSAGES,
    getResponseMessage,
    sortObject,
    buildQueryString,
    formatVnpDate,
    getClientIp,
    getBaseUrl,
    resolveVnpayConfig,
    signParams,
    toAsciiOrderInfo,
    createPaymentUrl,
    verifyReturnParams,
    createSandboxReturnQuery
};
