const Movie = require('../models/Movie');
const Room = require('../models/Room');
const Seat = require('../models/Seat');
const Showtime = require('../models/Showtime');
const Combo = require('../models/Combo');
const Booking = require('../models/Booking');
const ConflictDetector = require('../services/conflictDetector');
const { query, get } = require('../database/db');
const { emitShowtimeEvent } = require('../services/bookingEvents');

class ManagerController {
    // 1. Dashboard Thống kê chuyên sâu & Tỷ lệ lấp đầy rạp
    static async dashboard(req, res) {
        try {
            const cinemaId = req.adminCinemaId || null;
            // Suất chiếu hôm nay (lấy giờ địa phương và giới hạn 25 suất hiển thị gọn trên Dashboard)
            const nowLocal = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            const todayStr = `${nowLocal.getFullYear()}-${pad(nowLocal.getMonth() + 1)}-${pad(nowLocal.getDate())}`;
            const bounds = Showtime.getDayBounds(todayStr);

            const roomCountPromise = cinemaId
                ? get('SELECT COUNT(*) as count FROM rooms WHERE cinema_id = ?', [cinemaId])
                : get('SELECT COUNT(*) as count FROM rooms');

            const todayShowtimeWhere = cinemaId
                ? `status = 'scheduled' AND start_time >= ? AND start_time < ? AND room_id IN (SELECT id FROM rooms WHERE cinema_id = ?)`
                : `status = 'scheduled' AND start_time >= ? AND start_time < ?`;
            const todayShowtimeParams = cinemaId
                ? [bounds.start, bounds.end, cinemaId]
                : [bounds.start, bounds.end];

            const [stats, movieCountRow, roomCountRow, todayShowtimes] = await Promise.all([
                Booking.getDashboardStats(cinemaId),
                get('SELECT COUNT(*) as count FROM movies'),
                roomCountPromise,
                query(`
                    SELECT st.*, m.title as movie_title, r.room_name, r.total_seats,
                           (SELECT COUNT(*) FROM tickets t JOIN bookings b ON t.booking_id = b.id WHERE t.showtime_id = st.id AND b.booking_status != 'cancelled') as sold_seats
                    FROM (
                        SELECT * FROM showtimes
                        WHERE ${todayShowtimeWhere}
                        ORDER BY start_time ASC
                        LIMIT 25
                    ) st
                    JOIN movies m ON st.movie_id = m.id
                    JOIN rooms r ON st.room_id = r.id
                    ORDER BY st.start_time ASC
                `, todayShowtimeParams)
            ]);

            const totalMovies = movieCountRow ? Number(movieCountRow.count || 0) : 0;
            const totalRooms = roomCountRow ? Number(roomCountRow.count || 0) : 0;

            res.render('manager/dashboard', {
                title: 'Bảng Điều Khiển Quản Lý (Manager Dashboard)',
                stats,
                totalMovies,
                totalRooms,
                todayShowtimes,
                managerUser: req.currentUser || req.session.adminUser || req.session.user
            });
        } catch (err) {
            console.error('Lỗi manager dashboard:', err);
            const isProd = process.env.NODE_ENV === 'production';
            res.status(500).render('client/404', {
                title: '500 - Lỗi',
                message: isProd
                    ? 'Không thể tải dashboard lúc này. Vui lòng thử lại sau!'
                    : 'Không thể tải dashboard: ' + err.message
            });
        }
    }

    // 2. Quản lý Danh mục Phim (CRUD Phim)
    static async movies(req, res) {
        try {
            const movies = await Movie.getAll();
            res.render('manager/movies', {
                title: 'Quản Lý Danh Mục Phim',
                movies,
                error: req.query.error || null,
                success: req.query.success || null
            });
        } catch (err) {
            console.error('Lỗi quản lý phim:', err);
            res.redirect('/manager/dashboard');
        }
    }

    static createMovieForm(req, res) {
        res.render('manager/movie-form', {
            title: 'Thêm Phim Mới',
            movie: null,
            isEdit: false
        });
    }

    static async storeMovie(req, res) {
        try {
            const data = req.body;
            if (req.file) {
                data.poster_url = '/uploads/' + req.file.filename;
            }
            await Movie.create(data);
            res.redirect('/manager/movies?success=' + encodeURIComponent('Thêm phim mới thành công!'));
        } catch (err) {
            console.error('Lỗi thêm phim:', err);
            const msg = process.env.NODE_ENV === 'production'
                ? 'Không thể thêm phim mới. Vui lòng kiểm tra lại dữ liệu!'
                : 'Lỗi thêm phim: ' + err.message;
            res.redirect('/manager/movies?error=' + encodeURIComponent(msg));
        }
    }

    static async editMovieForm(req, res) {
        try {
            const movie = await Movie.findById(req.params.id);
            if (!movie) {
                return res.redirect('/manager/movies?error=' + encodeURIComponent('Không tìm thấy phim!'));
            }
            res.render('manager/movie-form', {
                title: `Sửa Thông Tin Phim - ${movie.title}`,
                movie,
                isEdit: true
            });
        } catch (err) {
            console.error('Lỗi sửa phim:', err);
            res.redirect('/manager/movies');
        }
    }

    static async updateMovie(req, res) {
        try {
            const data = req.body;
            if (req.file) {
                data.poster_url = '/uploads/' + req.file.filename;
            }
            await Movie.update(req.params.id, data);
            res.redirect('/manager/movies?success=' + encodeURIComponent('Cập nhật phim thành công!'));
        } catch (err) {
            console.error('Lỗi cập nhật phim:', err);
            const msg = process.env.NODE_ENV === 'production'
                ? 'Không thể cập nhật thông tin phim!'
                : 'Lỗi cập nhật phim: ' + err.message;
            res.redirect('/manager/movies?error=' + encodeURIComponent(msg));
        }
    }

    static async deleteMovie(req, res) {
        try {
            await Movie.delete(req.params.id);
            res.redirect('/manager/movies?success=' + encodeURIComponent('Xóa phim thành công!'));
        } catch (err) {
            res.redirect('/manager/movies?error=' + encodeURIComponent('Không thể xóa phim đã có suất chiếu! Vui lòng chuyển trạng thái phim sang "Ngừng chiếu".'));
        }
    }

    // 3. Quản lý Phòng chiếu & Sơ đồ ghế
    static async rooms(req, res) {
        try {
            const rooms = await Room.getAll(req.adminCinemaId || null);
            res.render('manager/rooms', {
                title: 'Quản Lý Phòng Chiếu & Sơ Đồ Ghế',
                rooms,
                error: req.query.error || null,
                success: req.query.success || null
            });
        } catch (err) {
            console.error('Lỗi phòng chiếu:', err);
            res.redirect('/manager/dashboard');
        }
    }

    static async createRoom(req, res) {
        try {
            const { room_name, screen_type, total_rows, seats_per_row, cinema_id } = req.body;
            await Room.create({
                room_name,
                screen_type,
                total_rows: Number(total_rows) || 7,
                seats_per_row: Number(seats_per_row) || 12,
                cinema_id: Number(cinema_id) || req.adminCinemaId || 1
            });
            Booking.invalidateCapacityCache();
            res.redirect('/manager/rooms?success=' + encodeURIComponent('Tạo phòng chiếu và tự sinh sơ đồ ghế thành công!'));
        } catch (err) {
            const msg = process.env.NODE_ENV === 'production'
                ? 'Không thể tạo phòng chiếu mới!'
                : 'Lỗi tạo phòng chiếu: ' + err.message;
            res.redirect('/manager/rooms?error=' + encodeURIComponent(msg));
        }
    }

    static async roomDetail(req, res) {
        try {
            const room = await Room.findById(req.params.id);
            if (!room) {
                return res.redirect('/manager/rooms?error=' + encodeURIComponent('Không tìm thấy phòng!'));
            }

            const seats = await Seat.getByRoomId(room.id);
            const seatsByRow = {};
            seats.forEach(s => {
                if (!seatsByRow[s.seat_row]) {
                    seatsByRow[s.seat_row] = [];
                }
                seatsByRow[s.seat_row].push(s);
            });

            res.render('manager/room-detail', {
                title: `Sơ Đồ Ghế - ${room.room_name}`,
                room,
                seatsByRow,
                rows: Object.keys(seatsByRow)
            });
        } catch (err) {
            console.error('Lỗi chi tiết phòng:', err);
            res.redirect('/manager/rooms');
        }
    }

    static async updateSeat(req, res) {
        try {
            const { seat_id, seat_type, price_multiplier } = req.body;
            await Seat.updateType(seat_id, seat_type, Number(price_multiplier));
            res.json({ success: true, message: 'Cập nhật loại ghế thành công!' });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    }

    // 4. Quản lý Suất chiếu & Thuật toán chống xung đột
    static async showtimes(req, res) {
        try {
            const filterDate = req.query.date || '';
            const showtimes = await Showtime.getAll(filterDate || null, filterDate ? 500 : 200, req.adminCinemaId || null);

            res.render('manager/showtimes', {
                title: 'Quản Lý Suất Chiếu & Lịch Trình',
                showtimes,
                filterDate,
                error: req.query.error || null,
                success: req.query.success || null
            });
        } catch (err) {
            console.error('Lỗi suất chiếu:', err);
            res.redirect('/manager/dashboard');
        }
    }

    static async createShowtimeForm(req, res) {
        try {
            const allMovies = await Movie.getAll();
            const movies = allMovies.filter(m => m.status !== 'ended');
            const rooms = await Room.getAll(req.adminCinemaId || null);

            res.render('manager/showtime-create', {
                title: 'Lập Lịch Suất Chiếu Mới (Kiểm Tra Xung Đột)',
                movies,
                rooms,
                error: null
            });
        } catch (err) {
            console.error('Lỗi form tạo suất chiếu:', err);
            res.redirect('/manager/showtimes');
        }
    }

    // API AJAX Kiểm tra xung đột thời gian thực trước khi submit
    static async apiCheckConflict(req, res) {
        try {
            const { room_id, start_time, duration, buffer_minutes } = req.query;

            if (!room_id || !start_time || !duration) {
                return res.status(400).json({ success: false, message: 'Thiếu dữ liệu để kiểm tra xung đột!' });
            }

            const conflictCheck = await ConflictDetector.checkConflict({
                roomId: Number(room_id),
                startTime: start_time,
                durationMinutes: Number(duration),
                bufferMinutes: Number(buffer_minutes) || 15
            });

            res.json(conflictCheck);
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    }

    // Lưu suất chiếu mới (Có áp dụng thuật toán kiểm tra xung đột)
    static async storeShowtime(req, res) {
        try {
            const { movie_id, room_id, start_time, buffer_minutes, base_price } = req.body;
            const movie = await Movie.findById(movie_id);

            if (!movie) {
                return res.redirect('/manager/showtimes?error=' + encodeURIComponent('Phim không tồn tại!'));
            }

            // 1. Áp dụng Thuật toán kiểm tra xung đột
            const conflictCheck = await ConflictDetector.checkConflict({
                roomId: Number(room_id),
                startTime: start_time,
                durationMinutes: Number(movie.duration),
                bufferMinutes: Number(buffer_minutes) || 15
            });

            if (conflictCheck.hasConflict) {
                const allMovies = await Movie.getAll();
                const movies = allMovies.filter(m => m.status !== 'ended');
                const rooms = await Room.getAll();
                return res.render('manager/showtime-create', {
                    title: 'Lập Lịch Suất Chiếu Mới',
                    movies,
                    rooms,
                    error: conflictCheck.message
                });
            }

            // 2. Không xung đột -> Lưu vào CSDL
            const newId = await Showtime.create({
                movie_id: Number(movie_id),
                room_id: Number(room_id),
                start_time: start_time.replace('T', ' '),
                end_time: conflictCheck.calculatedEndTime,
                buffer_minutes: Number(buffer_minutes) || 15,
                base_price: Number(base_price) || 80000
            });
            Booking.invalidateCapacityCache();

            emitShowtimeEvent('created', {
                showtimeId: newId,
                movieId: Number(movie_id),
                roomId: Number(room_id)
            });

            res.redirect('/manager/showtimes?success=' + encodeURIComponent('Tạo suất chiếu thành công! Không có xung đột lịch chiếu.'));
        } catch (err) {
            console.error('Lỗi tạo suất chiếu:', err);
            res.redirect('/manager/showtimes?error=' + encodeURIComponent('Lỗi hệ thống: ' + err.message));
        }
    }

    static async cancelShowtime(req, res) {
        try {
            const existing = await Showtime.findById(req.params.id);
            await Showtime.cancel(req.params.id);
            Booking.invalidateCapacityCache();
            emitShowtimeEvent('cancelled', {
                showtimeId: Number(req.params.id),
                movieId: existing ? existing.movie_id : null
            });
            res.redirect('/manager/showtimes?success=' + encodeURIComponent('Đã hủy suất chiếu thành công!'));
        } catch (err) {
            res.redirect('/manager/showtimes?error=' + encodeURIComponent(err.message));
        }
    }

    static async deleteShowtime(req, res) {
        try {
            const existing = await Showtime.findById(req.params.id);
            await Showtime.delete(req.params.id);
            Booking.invalidateCapacityCache();
            emitShowtimeEvent('deleted', {
                showtimeId: Number(req.params.id),
                movieId: existing ? existing.movie_id : null
            });
            res.redirect('/manager/showtimes?success=' + encodeURIComponent('Đã xóa suất chiếu!'));
        } catch (err) {
            res.redirect('/manager/showtimes?error=' + encodeURIComponent(err.message));
        }
    }

    // 5. Quản lý Combo Bắp Nước
    static async combos(req, res) {
        try {
            const combos = await Combo.getAll();
            res.render('manager/combos', {
                title: 'Quản Lý Bắp Nước & Combo',
                combos,
                error: req.query.error || null,
                success: req.query.success || null
            });
        } catch (err) {
            console.error('Lỗi combos:', err);
            res.redirect('/manager/dashboard');
        }
    }

    static async storeCombo(req, res) {
        try {
            const { name, description, price, image_url, status } = req.body;
            await Combo.create({ name, description, price: Number(price), image_url, status });
            res.redirect('/manager/combos?success=' + encodeURIComponent('Thêm combo thành công!'));
        } catch (err) {
            res.redirect('/manager/combos?error=' + encodeURIComponent(err.message));
        }
    }

    static async updateCombo(req, res) {
        try {
            const { name, description, price, image_url, status } = req.body;
            await Combo.update(req.params.id, { name, description, price: Number(price), image_url, status });
            res.redirect('/manager/combos?success=' + encodeURIComponent('Cập nhật combo thành công!'));
        } catch (err) {
            res.redirect('/manager/combos?error=' + encodeURIComponent(err.message));
        }
    }

    static async deleteCombo(req, res) {
        try {
            await Combo.delete(req.params.id);
            res.redirect('/manager/combos?success=' + encodeURIComponent('Xóa combo thành công!'));
        } catch (err) {
            res.redirect('/manager/combos?error=' + encodeURIComponent(err.message));
        }
    }

    // 6. Báo cáo Doanh thu & Chi tiết tỷ lệ lấp đầy
    static async reports(req, res) {
        try {
            const cinemaId = req.adminCinemaId || null;
            const [stats, bookings] = await Promise.all([
                Booking.getDashboardStats(cinemaId),
                Booking.getAll(null, cinemaId)
            ]);

            res.render('manager/reports', {
                title: 'Báo Cáo Doanh Thu & Tỷ Lệ Lấp Đầy',
                stats,
                bookings
            });
        } catch (err) {
            console.error('Lỗi báo cáo:', err);
            res.redirect('/manager/dashboard');
        }
    }
}

module.exports = ManagerController;
