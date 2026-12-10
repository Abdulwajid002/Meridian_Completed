const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT, 10) || 5432,
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'meridian_db',
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

// The 'connect' event fires for every new client the pool opens, not once per
// process, so an unguarded log here repeats throughout a run.
let announced = false;

pool.on('connect', () => {
  if (announced) return;
  announced = true;
  // Report the database actually connected to, not a hardcoded name. The old
  // line always said "meridian_db", so pointing DB_NAME somewhere else gave a
  // log that confidently named the wrong database — which is precisely what
  // made a DB_NAME mismatch so hard to spot.
  console.log(`  PostgreSQL connected to ${process.env.DB_NAME || 'meridian_db'}`);
});

pool.on('error', (err) => {
  console.error(' Unexpected error on idle PostgreSQL client:', err.message);
});

module.exports = {
  query: (text, params) => pool.query(text, params),
  pool,
};
