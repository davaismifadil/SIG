-- Schema PostgreSQL untuk menyimpan metadata dan data raster hasil parsing file GeoTIFF (.tif)
-- Kompatibel dengan PostgreSQL, Supabase, Neon, dan Vercel Postgres.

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
