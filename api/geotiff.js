// Vercel Serverless Function: /api/geotiff
// CRUD metadata & parsed raster grid (Float32Array BYTEA) untuk upload file .tif

const { getPool, ensureSchema, hasDatabaseConfig } = require("./_db");

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MB safety limit

function readJsonBody(req) {
  if (req.body && typeof req.body === "object") {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload terlalu besar (maks 4 MB)."), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error("Body JSON tidak valid."), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function formatRowMeta(row) {
  return {
    id: row.id,
    filename: row.filename,
    fileSize: Number(row.file_size),
    tiffWidth: row.tiff_width,
    tiffHeight: row.tiff_height,
    gridWidth: row.grid_width,
    gridHeight: row.grid_height,
    bbox: row.bbox,
    isLatLon: row.is_lat_lon,
    minMm: row.min_mm !== null ? Number(row.min_mm) : null,
    maxMm: row.max_mm !== null ? Number(row.max_mm) : null,
    avgMm: row.avg_mm !== null ? Number(row.avg_mm) : null,
    validPixels: row.valid_pixels,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (!hasDatabaseConfig()) {
    return res.status(503).json({
      ok: false,
      code: "DB_NOT_CONFIGURED",
      error: "Database PostgreSQL belum dikonfigurasi (set DATABASE_URL atau POSTGRES_URL).",
    });
  }

  try {
    await ensureSchema();
    const db = getPool();

    if (req.method === "GET") {
      const idParam = req.query && req.query.id;

      if (idParam !== undefined && idParam !== "") {
        const id = Number(idParam);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ ok: false, error: "Parameter id tidak valid." });
        }

        const { rows } = await db.query(
          `SELECT id, filename, file_size, tiff_width, tiff_height,
                  grid_width, grid_height, bbox, is_lat_lon,
                  min_mm, max_mm, avg_mm, valid_pixels,
                  raster_data, notes, created_at
           FROM geotiff_uploads
           WHERE id = $1`,
          [id]
        );

        if (!rows.length) {
          return res.status(404).json({ ok: false, error: "Data GeoTIFF tidak ditemukan." });
        }

        const row = rows[0];
        return res.status(200).json({
          ok: true,
          item: {
            ...formatRowMeta(row),
            rasterBase64: Buffer.from(row.raster_data).toString("base64"),
          },
        });
      }

      const { rows } = await db.query(
        `SELECT id, filename, file_size, tiff_width, tiff_height,
                grid_width, grid_height, bbox, is_lat_lon,
                min_mm, max_mm, avg_mm, valid_pixels,
                notes, created_at
         FROM geotiff_uploads
         ORDER BY created_at DESC
         LIMIT 50`
      );

      return res.status(200).json({
        ok: true,
        items: rows.map(formatRowMeta),
      });
    }

    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const {
        filename,
        fileSize = 0,
        tiffWidth,
        tiffHeight,
        gridWidth,
        gridHeight,
        bbox,
        isLatLon = true,
        minMm = null,
        maxMm = null,
        avgMm = null,
        validPixels = 0,
        rasterBase64,
        notes = null,
      } = body;

      if (
        typeof filename !== "string" ||
        !filename.trim() ||
        !Number.isInteger(tiffWidth) ||
        !Number.isInteger(tiffHeight) ||
        !Number.isInteger(gridWidth) ||
        !Number.isInteger(gridHeight) ||
        !Array.isArray(bbox) ||
        bbox.length !== 4 ||
        typeof rasterBase64 !== "string" ||
        !rasterBase64.length
      ) {
        return res.status(400).json({
          ok: false,
          error: "Payload upload GeoTIFF tidak lengkap atau format tidak valid.",
        });
      }

      const rasterBuffer = Buffer.from(rasterBase64, "base64");
      const expectedBytes = gridWidth * gridHeight * 4;
      if (rasterBuffer.length !== expectedBytes) {
        return res.status(400).json({
          ok: false,
          error: `Ukuran buffer raster (${rasterBuffer.length} B) tidak sesuai grid ${gridWidth}x${gridHeight} (${expectedBytes} B).`,
        });
      }

      const { rows } = await db.query(
        `INSERT INTO geotiff_uploads (
           filename, file_size, tiff_width, tiff_height,
           grid_width, grid_height, bbox, is_lat_lon,
           min_mm, max_mm, avg_mm, valid_pixels,
           raster_data, notes
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)
         RETURNING id, filename, file_size, tiff_width, tiff_height,
                   grid_width, grid_height, bbox, is_lat_lon,
                   min_mm, max_mm, avg_mm, valid_pixels,
                   notes, created_at`,
        [
          filename.trim().slice(0, 255),
          Number(fileSize) || 0,
          tiffWidth,
          tiffHeight,
          gridWidth,
          gridHeight,
          JSON.stringify(bbox),
          Boolean(isLatLon),
          minMm !== null ? Number(minMm) : null,
          maxMm !== null ? Number(maxMm) : null,
          avgMm !== null ? Number(avgMm) : null,
          Number(validPixels) || 0,
          rasterBuffer,
          notes ? String(notes) : null,
        ]
      );

      return res.status(201).json({
        ok: true,
        item: formatRowMeta(rows[0]),
      });
    }

    if (req.method === "DELETE") {
      const id = Number(req.query && req.query.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ ok: false, error: "Parameter id tidak valid." });
      }

      const { rowCount } = await db.query(
        `DELETE FROM geotiff_uploads WHERE id = $1`,
        [id]
      );

      if (!rowCount) {
        return res.status(404).json({ ok: false, error: "Data GeoTIFF tidak ditemukan." });
      }

      return res.status(200).json({ ok: true, deletedId: id });
    }

    res.setHeader("Allow", "GET, POST, DELETE, OPTIONS");
    return res.status(405).json({ ok: false, error: `Method ${req.method} tidak didukung.` });
  } catch (err) {
    const status = err.statusCode || (err.code === "DB_NOT_CONFIGURED" ? 503 : 500);
    return res.status(status).json({
      ok: false,
      error: err.message || "Kesalahan server database GeoTIFF.",
    });
  }
};
