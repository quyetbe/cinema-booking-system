const { query, get, run } = require('../database/db');

function formatLocalMysqlDateTime(d = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function getDayBounds(dateStr) {
    if (typeof dateStr !== 'string') return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    const nextDay = new Date(y, m - 1, d + 1);
    const pad = (n) => String(n).padStart(2, '0');
    const nextStr = `${nextDay.getFullYear()}-${pad(nextDay.getMonth() + 1)}-${pad(nextDay.getDate())}`;
    return {
        start: `${match[1]}-${match[2]}-${match[3]} 00:00:00`,
        end: `${nextStr} 00:00:00`
    };
}

class Showtime {
    static async getAll(filterDate = null, limit = null, cinemaId = null) {
        const bounds = filterDate ? getDayBounds(filterDate) : null;
        const innerConds = [];
        const innerParams = [];
        if (bounds) {
            innerConds.push('start_time >= ? AND start_time < ?');
            innerParams.push(bounds.start, bounds.end);
        } else if (filterDate) {
            innerConds.push('DATE(start_time) = DATE(?)');
            innerParams.push(filterDate);
        }
        if (cinemaId) {
            innerConds.push('room_id IN (SELECT id FROM rooms WHERE cinema_id = ?)');
            innerParams.push(Number(cinemaId));
        }

        const innerWhere = innerConds.length ? ` WHERE ${innerConds.join(' AND ')}` : '';
        const params = [...innerParams];
        let fromClause;
        if (limit) {
            fromClause = `(SELECT * FROM showtimes${innerWhere} ORDER BY start_time DESC LIMIT ?) st`;
            params.push(Number(limit));
        } else {
            fromClause = `showtimes st${innerWhere.replace(/\b(start_time|room_id)\b/g, 'st.$1')}`;
        }

        const sql = `
            SELECT st.*, 
                   m.title as movie_title, m.poster_url, m.duration, m.age_rating,
                   r.room_name, r.screen_type, r.cinema_id, r.total_seats,
                   c.name as cinema_name, c.city as cinema_city, c.district as cinema_district,
                   (SELECT COUNT(*) FROM tickets t 
                    JOIN bookings b ON t.booking_id = b.id 
                    WHERE t.showtime_id = st.id AND b.booking_status != 'cancelled') as booked_seats
            FROM ${fromClause}
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            ORDER BY st.start_time DESC
        `;
        return await query(sql, params);
    }

    static async findById(id) {
        return await get(`
            SELECT st.*, 
                   m.title as movie_title, m.original_title, m.poster_url, m.banner_url,
                   m.duration, m.genre, m.age_rating, m.trailer_url,
                   r.room_name, r.screen_type, r.total_rows, r.seats_per_row, r.cinema_id, r.total_seats,
                   c.name as cinema_name, c.city as cinema_city, c.district as cinema_district, c.address as cinema_address,
                   (SELECT COUNT(*) FROM tickets t 
                    JOIN bookings b ON t.booking_id = b.id 
                    WHERE t.showtime_id = st.id AND b.booking_status != 'cancelled') as booked_seats
            FROM showtimes st
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            WHERE st.id = ?
        `, [id]);
    }

    static async getByMovie(movieId, filterDate = null, cinemaId = null) {
        let sql = `
            SELECT st.*, 
                   r.room_name, r.screen_type, r.cinema_id, r.total_seats,
                   c.name as cinema_name, c.city as cinema_city, c.district as cinema_district, c.address as cinema_address,
                   (SELECT COUNT(*) FROM tickets t 
                    JOIN bookings b ON t.booking_id = b.id 
                    WHERE t.showtime_id = st.id AND b.booking_status != 'cancelled') as booked_seats
            FROM showtimes st
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            WHERE st.movie_id = ? AND st.status = 'scheduled'
        `;
        const params = [movieId];

        if (cinemaId) {
            sql += ` AND r.cinema_id = ?`;
            params.push(Number(cinemaId));
        }

        const nowStr = formatLocalMysqlDateTime();
        if (filterDate) {
            const bounds = getDayBounds(filterDate);
            if (bounds) {
                sql += ` AND st.start_time >= ? AND st.start_time < ? AND st.start_time > ?`;
                params.push(bounds.start, bounds.end, nowStr);
            } else {
                sql += ` AND DATE(st.start_time) = DATE(?) AND st.start_time > ?`;
                params.push(filterDate, nowStr);
            }
        } else {
            // Chỉ hiện các suất chiếu chưa tới giờ bắt đầu
            sql += ` AND st.start_time > ?`;
            params.push(nowStr);
        }

        sql += ` ORDER BY st.start_time ASC`;
        return await query(sql, params);
    }

    static async getByDate(dateStr, cinemaId = null) {
        const bounds = getDayBounds(dateStr);
        let sql = `
            SELECT st.*, 
                   m.title as movie_title, m.poster_url, m.duration, m.age_rating,
                   r.room_name, r.screen_type, r.cinema_id,
                   c.name as cinema_name, c.city as cinema_city, c.district as cinema_district
            FROM showtimes st
            JOIN movies m ON st.movie_id = m.id
            JOIN rooms r ON st.room_id = r.id
            LEFT JOIN cinemas c ON r.cinema_id = c.id
            WHERE st.status = 'scheduled'
        `;
        const params = [];
        if (bounds) {
            sql += ` AND st.start_time >= ? AND st.start_time < ?`;
            params.push(bounds.start, bounds.end);
        } else {
            sql += ` AND DATE(st.start_time) = DATE(?)`;
            params.push(dateStr);
        }
        if (cinemaId) {
            sql += ` AND r.cinema_id = ?`;
            params.push(Number(cinemaId));
        }
        sql += ` ORDER BY st.start_time ASC`;
        return await query(sql, params);
    }

    static async create({ movie_id, room_id, start_time, end_time, buffer_minutes = 15, base_price = 80000 }) {
        const result = await run(`
            INSERT INTO showtimes (movie_id, room_id, start_time, end_time, buffer_minutes, base_price, status)
            VALUES (?, ?, ?, ?, ?, ?, 'scheduled')
        `, [movie_id, room_id, start_time, end_time, buffer_minutes, base_price]);
        return result.lastInsertRowid;
    }

    static async update(id, { movie_id, room_id, start_time, end_time, buffer_minutes, base_price, status }) {
        return await run(`
            UPDATE showtimes SET
                movie_id = ?, room_id = ?, start_time = ?, end_time = ?,
                buffer_minutes = ?, base_price = ?, status = ?
            WHERE id = ?
        `, [movie_id, room_id, start_time, end_time, buffer_minutes, base_price, status, id]);
    }

    static async delete(id) {
        // Kiểm tra xem đã có vé đặt chưa
        const ticketCount = await get(`
            SELECT COUNT(*) as count FROM tickets WHERE showtime_id = ?
        `, [id]);
        if (ticketCount && ticketCount.count > 0) {
            throw new Error('Không thể xóa suất chiếu đã có khách đặt vé! Bạn chỉ có thể hủy suất chiếu.');
        }
        return await run('DELETE FROM showtimes WHERE id = ?', [id]);
    }

    static async cancel(id) {
        return await run("UPDATE showtimes SET status = 'cancelled' WHERE id = ?", [id]);
    }
}

Showtime.getDayBounds = getDayBounds;
Showtime.formatLocalMysqlDateTime = formatLocalMysqlDateTime;

module.exports = Showtime;
