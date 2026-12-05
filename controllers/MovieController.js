const Movie = require('../models/Movie');
const Showtime = require('../models/Showtime');
const { get } = require('../database/db');
const { bookingEvents } = require('../services/bookingEvents');

function groupShowtimesByScreenType(showtimes) {
    const grouped = {};
    showtimes.forEach(st => {
        const key = st.screen_type || '2D';
        if (!grouped[key]) grouped[key] = [];
        grouped[key].push(st);
    });
    return grouped;
}

function getLocalTodayStr() {
    const today = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
}

class MovieController {
    static async detail(req, res) {
        try {
            const movieId = req.params.id;
            const movie = await Movie.findById(movieId);

            if (!movie) {
                return res.status(404).render('client/404', {
                    title: 'Không Tìm Thấy Phim',
                    message: 'Phim bạn đang tìm không tồn tại hoặc đã ngừng chiếu.'
                });
            }

            // Tạo danh sách 10 ngày tới
            const today = new Date();
            const dates = [];
            const daysOfWeek = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];

            for (let i = 0; i < 10; i++) {
                const d = new Date(today);
                d.setDate(d.getDate() + i);
                const pad = (n) => String(n).padStart(2, '0');
                const dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
                const dayName = i === 0 ? 'Hôm nay' : (i === 1 ? 'Ngày mai' : daysOfWeek[d.getDay()]);
                const label = `${d.getDate()}/${d.getMonth() + 1}`;

                dates.push({
                    dateStr,
                    dayName,
                    label
                });
            }

            const selectedDate = req.query.date || dates[0].dateStr;

            // Nếu người dùng chọn một ngày xa hơn qua bộ chọn lịch, bổ sung tab đó vào danh sách
            if (req.query.date && !dates.some(d => d.dateStr === req.query.date)) {
                const parts = req.query.date.split('-');
                if (parts.length === 3) {
                    const selD = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
                    if (!isNaN(selD.getTime())) {
                        dates.push({
                            dateStr: req.query.date,
                            dayName: daysOfWeek[selD.getDay()],
                            label: `${selD.getDate()}/${selD.getMonth() + 1}`
                        });
                        dates.sort((a, b) => a.dateStr.localeCompare(b.dateStr));
                    }
                }
            }

            // Lọc lịch chiếu ĐÚNG theo cơ sở rạp đã chọn (query param hoặc cookie)
            const rawCinemaId = req.query.cinema_id || req.cookies.selectedCinemaId || null;
            const selectedCinemaId = rawCinemaId ? Number(rawCinemaId) : null;
            let currentCinema = null;
            if (selectedCinemaId) {
                currentCinema = await get('SELECT * FROM cinemas WHERE id = ?', [selectedCinemaId]);
            }

            const showtimes = await Showtime.getByMovie(movieId, selectedDate, selectedCinemaId);

            // Nhóm suất chiếu theo định dạng phòng (IMAX, 3D, 2D)
            const groupedShowtimes = groupShowtimesByScreenType(showtimes);

            const statusLabel = movie.status === 'now_showing' ? 'Phim Đang Chiếu' : 'Phim Sắp Chiếu';
            const breadcrumbs = [
                { label: 'Phim', url: '/movies' },
                { label: statusLabel, url: `/movies?status=${movie.status}` },
                { label: movie.title }
            ];

            res.render('client/movie-detail', {
                title: `${movie.title} - Lịch Chiếu & Đặt Vé`,
                movie,
                dates,
                selectedDate,
                groupedShowtimes,
                totalShowtimes: showtimes.length,
                currentCinema,
                serverNowMs: Date.now(),
                breadcrumbs
            });
        } catch (err) {
            console.error('Lỗi chi tiết phim:', err);
            res.status(500).render('client/404', {
                title: '500 - Lỗi',
                message: 'Không thể tải chi tiết phim: ' + err.message
            });
        }
    }

    static async apiShowtimes(req, res) {
        try {
            const movieId = req.params.id;
            const selectedDate = req.query.date || getLocalTodayStr();
            const rawCinemaId = req.query.cinema_id || req.cookies.selectedCinemaId || null;
            const selectedCinemaId = rawCinemaId ? Number(rawCinemaId) : null;

            const showtimes = await Showtime.getByMovie(movieId, selectedDate, selectedCinemaId);
            const groupedShowtimes = groupShowtimesByScreenType(showtimes);

            res.json({
                success: true,
                serverNowMs: Date.now(),
                selectedDate,
                totalShowtimes: showtimes.length,
                groupedShowtimes
            });
        } catch (err) {
            console.error('Lỗi apiShowtimes:', err);
            res.status(500).json({ success: false, message: 'Không thể tải lịch chiếu thời gian thực!' });
        }
    }

    static apiShowtimesStream(req, res) {
        const movieId = Number(req.params.id);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        res.write(`data: ${JSON.stringify({ type: 'connected', movieId })}\n\n`);

        const onChange = (payload) => {
            if (!payload) return;
            if (!payload.movieId || Number(payload.movieId) === movieId) {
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
}

module.exports = MovieController;
