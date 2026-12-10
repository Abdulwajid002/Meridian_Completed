const db = require('../config/db');

/**
 * Data Access Layer (DAL) for Users table
 * Only contains raw database queries for users
 */
const userRepository = {
  async findByEmail(email) {
    const query = `
      SELECT user_id, full_name, email, password_hash, role, phone, 
             linkedin_url, github_url, portfolio_url, location, created_at 
      FROM users 
      WHERE LOWER(email) = LOWER($1)
    `;
    const result = await db.query(query, [email.trim()]);
    return result.rows[0] || null;
  },

  async findById(userId) {
    const query = `
      SELECT user_id, full_name, email, role, phone, linkedin_url, 
             github_url, portfolio_url, location, created_at
      FROM users
      WHERE user_id = $1
    `;
    const result = await db.query(query, [userId]);
    return result.rows[0] || null;
  },

  async createUser({ full_name, email, password_hash, role = 'user' }) {
    const query = `
      INSERT INTO users (full_name, email, password_hash, role)
      VALUES ($1, $2, $3, $4)
      RETURNING user_id, full_name, email, role, created_at
    `;
    const result = await db.query(query, [
      full_name.trim(),
      email.trim().toLowerCase(),
      password_hash,
      role,
    ]);
    return result.rows[0];
  },

  async updateProfile(userId, { full_name, phone, linkedin_url, github_url, portfolio_url, location }) {
    const query = `
      UPDATE users
      SET full_name = COALESCE($1, full_name),
          phone = COALESCE($2, phone),
          linkedin_url = COALESCE($3, linkedin_url),
          github_url = COALESCE($4, github_url),
          portfolio_url = COALESCE($5, portfolio_url),
          location = COALESCE($6, location)
      WHERE user_id = $7
      RETURNING user_id, full_name, email, role, phone, linkedin_url, 
                github_url, portfolio_url, location, created_at
    `;
    const params = [
      full_name !== undefined ? full_name.trim() : null,
      phone !== undefined ? phone.trim() : null,
      linkedin_url !== undefined ? linkedin_url.trim() : null,
      github_url !== undefined ? github_url.trim() : null,
      portfolio_url !== undefined ? portfolio_url.trim() : null,
      location !== undefined ? location.trim() : null,
      userId,
    ];
    const result = await db.query(query, params);
    return result.rows[0];
  },

  async updatePassword(userId, password_hash) {
    const query = `
      UPDATE users
      SET password_hash = $1
      WHERE user_id = $2
      RETURNING user_id, full_name, email
    `;
    const result = await db.query(query, [password_hash, userId]);
    return result.rows[0] || null;
  },
};

module.exports = userRepository;
