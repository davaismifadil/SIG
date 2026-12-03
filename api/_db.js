const { Pool } = require("pg");

let pool = null;
let schemaReadyPromise = null;

function getConnectionString() {
  return process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
}

function getPool() {
  const connectionString = getConnectionString();
  if (!connectionString) {
    const err = new Error(
      "DATABASE_URL atau POSTGRES_URL belum dikonfigurasi."
    );
    err.code = "DB_NOT_CONFIGURED";
    throw err;
  }

  if (!pool) {
    const isLocal =
      connectionString.includes("localhost") ||
      connectionString.includes("127.0.0.1");

    pool = new Pool({
      connectionString,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 8000,
    });
  }

  return pool;
}

async function ensureSchema() {
  if (!schemaReadyPromise) {
    const db = getPool();
    schemaReadyPromise = db
      .query(`
        CREATE TABLE IF NOT EXISTS geotiff_uploads (
          id           SERIAL PRIMARY KEY,
          filename     VARCHAR(255) NOT NULL,
          file_size    BIGINT NOT NULL DEFAULT 0,
          tiff_width   INTEGER NOT NULL,
          tiff_height  INTEGER NOT NULL,
          grid_width   INTEGER NOT NULL,
          grid_height  INTEGER NOT NULL,
          bbox         JSONB NOT NULL,
          is_lat_lon   BOOLEAN NOT NULL DEFAULT TRUE,
          min_mm       DOUBLE PRECISION,
          max_mm       DOUBLE PRECISION,
          avg_mm       DOUBLE PRECISION,
          valid_pixels INTEGER NOT NULL DEFAULT 0,
          raster_data  BYTEA NOT NULL,
          notes        TEXT,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_geotiff_uploads_created_at
          ON geotiff_uploads (created_at DESC);
      `)
      .catch((err) => {
        schemaReadyPromise = null;
        throw err;
      });
  }
  return schemaReadyPromise;
}

module.exports = {
  getPool,
  ensureSchema,
  hasDatabaseConfig: () => Boolean(getConnectionString()),
};
