require('dotenv').config();
const express = require('express');
const path = require('path');
const zlib = require('zlib');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

// Khởi tạo CSDL & kết nối
require('./database/db');

// Import Middlewares
const { checkAuth } = require('./middlewares/authMiddleware');

// Import Routes
const authRoutes = require('./routes/authRoutes');
const clientRoutes = require('./routes/clientRoutes');
const staffRoutes = require('./routes/staffRoutes');
const managerRoutes = require('./routes/managerRoutes');
const adminRoutes = require('./routes/adminRoutes');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const ADMIN_PORT = Number(process.env.ADMIN_PORT || 3001);
const isProd = process.env.NODE_ENV === 'production';

// Tin cậy reverse proxy trên môi trường cloud (Render, Koyeb, Railway...) để cookie Secure hoạt động đúng
if (isProd) {
    app.set('trust proxy', 1);
}

// Tắt header công nghệ Express (Chống footprinting)
app.disable('x-powered-by');

// Cấu hình HTTP Security Headers với Helmet
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com", "https://unpkg.com"],
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
            fontSrc: ["'self'", "https://cdnjs.cloudflare.com", "https://fonts.gstatic.com"],
            imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
            childSrc: ["'self'", "https://www.youtube.com", "https://youtube.com", "https://*.youtube.com", "https://www.youtube-nocookie.com", "https://*.youtube-nocookie.com"],
            frameSrc: ["'self'", "https://www.youtube.com", "https://youtube.com", "https://*.youtube.com", "https://www.youtube-nocookie.com", "https://*.youtube-nocookie.com"],
            connectSrc: ["'self'"],
            formAction: ["'self'", "https://sandbox.vnpayment.vn", "https://pay.vnpay.vn", "https://*.vnpayment.vn"],
            upgradeInsecureRequests: null
        }
    },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    strictTransportSecurity: isProd ? { maxAge: 15552000, includeSubDomains: true } : false
}));

// Cấu hình View Engine (EJS)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Cấu hình Static Files & Uploads (Bật ETag + Cache-Control hợp lý cho ảnh & CSS/JS, chống MIME sniffing cho uploads)
app.use(express.static(path.join(__dirname, 'public'), {
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        if (/\.(jpg|jpeg|png|gif|webp|svg|ico|woff2?|ttf|eot)$/i.test(filePath)) {
            res.set('Cache-Control', 'public, max-age=604800');
        } else {
            res.set('Cache-Control', 'public, max-age=3600');
        }
    }
}));
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
    etag: true,
    lastModified: true,
    maxAge: '1d',
    setHeaders: (res) => {
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Cache-Control', 'public, max-age=86400');
    }
}));

// Cấu hình Body Parser & Cookie Parser
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());

// Nén Gzip gọn nhẹ cho HTML/JSON >= 1KB (bỏ qua SSE /stream để không buffer thời gian thực)
app.use((req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const acceptHeader = String(req.headers['accept'] || '');
    if (
        req.method === 'HEAD' ||
        !acceptEncoding.includes('gzip') ||
        req.path.includes('/stream') ||
        acceptHeader.includes('text/event-stream')
    ) {
        return next();
    }

    const origSend = res.send.bind(res);
    res.send = function compressedSend(body) {
        if (
            res.headersSent ||
            res.getHeader('Content-Encoding') ||
            res.statusCode === 204 ||
            res.statusCode === 304 ||
            (typeof body !== 'string' && !Buffer.isBuffer(body))
        ) {
            return origSend(body);
        }

        const ct = String(res.getHeader('Content-Type') || '');
        const isCompressible =
            !ct ||
            ct.includes('text/') ||
            ct.includes('application/json') ||
            ct.includes('application/javascript') ||
            ct.includes('image/svg+xml');

        if (!isCompressible) {
            return origSend(body);
        }

        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        if (buf.length < 1024) {
            return origSend(body);
        }

        if (!ct && typeof body === 'string') {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
        }
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Encoding', 'gzip');
        res.removeHeader('Content-Length');

        zlib.gzip(buf, (err, compressed) => {
            if (err) {
                res.removeHeader('Content-Encoding');
                return origSend(body);
            }
            if (!res.headersSent) {
                res.setHeader('Content-Length', compressed.length);
            }
            res.end(compressed);
        });
        return res;
    };

    next();
});

// Cấu hình Session bảo mật
if (isProd && !process.env.SESSION_SECRET) {
    console.warn('⚠️ CẢNH BÁO BẢO MẬT: Chưa cấu hình SESSION_SECRET trên môi trường production!');
}
app.use(session({
    name: 'cinestar_sid', // Đổi tên cookie session mặc định tránh nhận diện công nghệ
    secret: process.env.SESSION_SECRET || 'cinestar_secret_key_cnpm_nhom10_2026',
    resave: false,
    saveUninitialized: false, // Tránh tạo session rác không cần thiết
    cookie: {
        httpOnly: true, // Ngăn chặn mã JavaScript phía client đánh cắp cookie (chống XSS Cookie Theft)
        secure: isProd, // Bật cờ Secure khi chạy HTTPS trên production
        sameSite: 'lax', // Ngăn chặn các cuộc tấn công Cross-Site Request Forgery (CSRF)
        maxAge: 24 * 60 * 60 * 1000 // 24 giờ
    }
}));

// Giới hạn tần suất request (Rate Limiting) cho các thao tác đăng nhập & đăng ký
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 phút
    max: 100, // Tối đa 100 lượt thao tác trong 15 phút
    skip: (req) => req.method === 'GET', // Chỉ áp dụng giới hạn cho request POST gửi biểu mẫu
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Bạn đã thực hiện quá nhiều yêu cầu xác thực. Vui lòng thử lại sau 15 phút để bảo đảm an toàn!'
});
app.use('/auth/login', authLimiter);
app.use('/auth/register', authLimiter);

// Chống CSRF cơ bản: Kiểm tra Host và Origin cho các request thay đổi trạng thái (POST/PUT/DELETE)
app.use((req, res, next) => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
        const origin = req.headers['origin'];
        const host = req.headers['x-forwarded-host'] || req.headers['host'];
        if (origin && host) {
            try {
                const originHost = new URL(origin).host;
                if (originHost !== host && originHost.replace('localhost', '127.0.0.1') !== host.replace('localhost', '127.0.0.1')) {
                    return res.status(403).send('Yêu cầu bị từ chối do vi phạm quy tắc bảo mật nguồn gốc (Cross-Origin Request Blocked).');
                }
            } catch (e) {
                // Bỏ qua lỗi URL parse
            }
        }
    }
    next();
});

// Global Authentication Middleware (Tách phiên song song Client & Admin/Manager)
app.use(checkAuth);

// Điều hướng tự động cho Cổng Quản Trị song song (http://localhost:3001 khi chạy local)
app.get('/', (req, res, next) => {
    if (!isProd && req.socket && req.socket.localPort === ADMIN_PORT) {
        const adminUser = req.session && req.session.adminUser;
        if (!adminUser) {
            return res.redirect('/auth/login?portal=admin');
        }
        if (adminUser.role_name === 'admin' || adminUser.role_name === 'manager') return res.redirect('/manager/dashboard');
        return res.redirect('/staff/pos');
    }
    return next();
});

// Đường dẫn đăng nhập nhanh cổng quản trị
app.get('/admin/login', (req, res) => res.redirect('/auth/login?portal=admin'));
app.get('/manager/login', (req, res) => res.redirect('/auth/login?portal=admin'));

// Đăng ký các Routes theo phân hệ
app.use('/auth', authRoutes);
app.use('/staff', staffRoutes);
app.use('/manager', managerRoutes);
app.use('/admin', adminRoutes);
app.use('/', clientRoutes);

// Xử lý trang 404 Not Found
app.use((req, res) => {
    res.status(404).render('client/404', {
        title: '404 - Không Tìm Thấy Trang',
        message: 'Trang bạn đang yêu cầu không tồn tại hoặc đã bị gỡ bỏ.'
    });
});

// Xử lý lỗi toàn cục 500 (Không lộ thông tin nhạy cảm của server khi ở môi trường production)
app.use((err, req, res, next) => {
    console.error('SERVER ERROR:', err);
    res.status(500).render('client/404', {
        title: '500 - Lỗi Máy Chủ Nội Bộ',
        message: isProd 
            ? 'Hệ thống đang gặp sự cố tạm thời. Vui lòng thử lại sau ít phút!'
            : 'Có lỗi xảy ra trong quá trình xử lý: ' + err.message
    });
});

// Khởi động song song 2 giao diện: Khách hàng (:3000) & Quản trị Admin/Manager (:3001)
app.listen(PORT, () => {
    console.log('====================================================================');
    console.log('🎬 CINESTAR CINEMA - HỆ THỐNG ĐẶT VÉ VÀ QUẢN LÝ SUẤT CHIẾU');
    console.log('📚 ĐỒ ÁN CHUYÊN NGÀNH CÔNG NGHỆ PHẦN MỀM - NHÓM 10');
    console.log('👤 Sinh viên thực hiện:');
    console.log('   1. Nguyễn Mạnh Quyết (MSV: 20231053) - Phân hệ Manager & Admin');
    console.log('   2. Hà Thái Bảo      (MSV: 20231045) - Phân hệ Client & Staff');
    console.log('--------------------------------------------------------------------');
    console.log(`🌐 Giao diện KHÁCH HÀNG (Client)       : http://localhost:${PORT}`);
    console.log(`🛡️  Giao diện QUẢN TRỊ (Admin/Manager)  : http://localhost:${ADMIN_PORT}`);
    console.log(`🔒 Bảo mật: Helmet | Rate Limiting | Khóa tài khoản sai 5 lần | Phiên song song`);
    console.log('====================================================================');
});

if (!isProd && ADMIN_PORT !== PORT) {
    const adminServer = app.listen(ADMIN_PORT, () => {
        console.log(`✅ Cổng Quản trị song song (Admin / Manager) đang chạy tại: http://localhost:${ADMIN_PORT}`);
    });
    adminServer.on('error', (err) => {
        console.error(`⚠️ Không thể mở cổng Admin song song ${ADMIN_PORT}:`, err.message);
    });
}
