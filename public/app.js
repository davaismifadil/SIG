// WebGIS Dinamis Kesesuaian Lahan Kakao - Kabupaten Lampung Barat
// Model: 0.30 * Elevasi + 0.35 * Lereng + 0.35 * Curah Hujan

const state = {
  meta: null,
  elev: null,       // Uint8Array (0=nodata, 1..4)
  slope: null,      // Uint8Array (0=nodata, 1..4)
  kec: null,        // Uint8Array (255=outside)
  chirpsBase: null, // Uint16Array (mm/year)
  activeRain: null, // Float32Array (mm/year)
  rainMode: "baseline", // 'baseline' | 'realtime' | 'manual'
  simType: "offset",    // 'offset' | 'uniform' | 'geotiff'
  layerType: "skor_akhir",
  selectedKec: "ALL",
  realtimeData: null,
  autoRefreshTimer: null,
  map: null,
  rasterOverlay: null,
  kecLayer: null,
  gridMarkersLayer: null,
  canvas: null,
  ctx: null,
};

// Reklasifikasi curah hujan tahunan sesuai laporan (min <= v < max)
function reclassifyRain(mm) {
  if (mm < 3500) return 4; // Sangat Sesuai
  if (mm < 3700) return 3; // Cukup Sesuai
  if (mm < 3900) return 2; // Sesuai Marginal
  return 1;                // Tidak Sesuai (>= 3900)
}

function scoreToClass(score) {
  if (score >= 3.25) return 4; // S1
  if (score >= 2.5) return 3;  // S2
  if (score >= 1.75) return 2; // S3
  return 1;                    // N
}

function classLabel(cls) {
  switch (cls) {
    case 4: return "S1 - Sangat Sesuai";
    case 3: return "S2 - Cukup Sesuai";
    case 2: return "S3 - Sesuai Marginal";
    default: return "N - Tidak Sesuai";
  }
}

// Color interpolation helpers
function lerpColor(c1, c2, t) {
  return [
    Math.round(c1[0] + (c2[0] - c1[0]) * t),
    Math.round(c1[1] + (c2[1] - c1[1]) * t),
    Math.round(c1[2] + (c2[2] - c1[2]) * t),
  ];
}

function colorForScore(score) {
  // 1.0 (Red) -> 2.0 (Orange) -> 3.0 (Yellow-Lime) -> 4.0 (Emerald Green)
  const stops = [
    [220, 38, 38],   // 1.0
    [245, 158, 11],  // 2.0
    [163, 230, 53],  // 3.0
    [22, 163, 74],   // 4.0
  ];
  const clamped = Math.max(1, Math.min(4, score));
  const idx = Math.min(2, Math.floor(clamped - 1));
  const t = clamped - 1 - idx;
  return lerpColor(stops[idx], stops[idx + 1], t);
}

function colorForClass(cls) {
  if (cls === 4) return [22, 163, 74];
  if (cls === 3) return [132, 204, 22];
  if (cls === 2) return [245, 158, 11];
  return [239, 68, 68];
}

function colorForRainMm(mm) {
  // 2500 (light sky) -> 3500 (cyan-blue) -> 4200 (deep indigo)
  const t = Math.max(0, Math.min(1, (mm - 2500) / 1700));
  if (t < 0.5) {
    return lerpColor([125, 211, 252], [37, 99, 235], t * 2);
  }
  return lerpColor([37, 99, 235], [88, 28, 135], (t - 0.5) * 2);
}

async function init() {
  const [metaResp, binResp, geoResp] = await Promise.all([
    fetch("data/meta.json"),
    fetch("data/grid.bin"),
    fetch("data/kecamatan.geojson"),
  ]);

  state.meta = await metaResp.json();
  const buf = await binResp.arrayBuffer();
  const geojson = await geoResp.json();

  const total = state.meta.width * state.meta.height;
  state.elev = new Uint8Array(buf, 0, total);
  state.slope = new Uint8Array(buf, total, total);
  state.kec = new Uint8Array(buf, total * 2, total);
  // Copy into aligned Uint16Array
  const rawRain = new Uint16Array(buf.slice(total * 3, total * 5));
  state.chirpsBase = rawRain;
  state.activeRain = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    state.activeRain[i] = rawRain[i];
  }

  state.canvas = document.createElement("canvas");
  state.canvas.width = state.meta.width;
  state.canvas.height = state.meta.height;
  state.ctx = state.canvas.getContext("2d");

  initMap(geojson);
  populateKecSelect();
  bindEvents();
  recomputeAndRender();
}

function initMap(geojson) {
  const bounds = state.meta.bounds; // [[S, W], [N, E]]
  const map = L.map("map", {
    center: [(bounds[0][0] + bounds[1][0]) / 2, (bounds[0][1] + bounds[1][1]) / 2],
    zoom: 10,
    zoomControl: true,
  });

  const osm = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap",
    maxZoom: 18,
  });

  const cartoDark = L.tileLayer(
    "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
    { attribution: "&copy; CARTO", maxZoom: 19 }
  ).addTo(map);

  const esriSat = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { attribution: "&copy; Esri", maxZoom: 18 }
  );

  L.control
    .layers(
      { "Carto Dark": cartoDark, "OpenStreetMap": osm, "Citra Satelit (Esri)": esriSat },
      {},
      { position: "topright" }
    )
    .addTo(map);

  state.rasterOverlay = L.imageOverlay("", bounds, {
    opacity: 0.8,
    interactive: false,
  }).addTo(map);

  state.kecLayer = L.geoJSON(geojson, {
    style: {
      color: "#cbd5e1",
      weight: 1.1,
      opacity: 0.65,
      fillOpacity: 0.0,
    },
    onEachFeature: (feature, layer) => {
      layer.bindTooltip(feature.properties.name, { sticky: true, direction: "top" });
      layer.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        inspectAtLatLng(e.latlng, feature.properties.name);
      });
    },
  }).addTo(map);

  state.gridMarkersLayer = L.layerGroup().addTo(map);

  map.on("click", (e) => inspectAtLatLng(e.latlng, null));
  map.fitBounds(bounds, { padding: [20, 20] });
  state.map = map;
}

function inspectAtLatLng(latlng, kecNameOverride) {
  const { width, height, bounds, kecamatan } = state.meta;
  const [[south, west], [north, east]] = bounds;
  if (latlng.lat < south || latlng.lat > north || latlng.lng < west || latlng.lng > east) {
    return;
  }
  const col = Math.min(width - 1, Math.max(0, Math.floor(((latlng.lng - west) / (east - west)) * width)));
  const row = Math.min(height - 1, Math.max(0, Math.floor(((north - latlng.lat) / (north - south)) * height)));
  const idx = row * width + col;

  const ev = state.elev[idx];
  const sl = state.slope[idx];
  if (ev === 0 || sl === 0) {
    L.popup()
      .setLatLng(latlng)
      .setContent("<strong>Di luar wilayah kajian</strong>")
      .openOn(state.map);
    return;
  }

  const rainMm = state.activeRain[idx];
  const rainSc = reclassifyRain(rainMm);
  const skor = 0.30 * ev + 0.35 * sl + 0.35 * rainSc;
  const cls = scoreToClass(skor);
  const kecId = state.kec[idx];
  const kecName = kecNameOverride || (kecId < kecamatan.length ? kecamatan[kecId] : "-");

  const html = `
    <div style="min-width:190px">
      <div style="font-weight:700;margin-bottom:4px;">Kec. ${kecName}</div>
      <div>Skor Akhir: <strong>${skor.toFixed(2)}</strong></div>
      <div>Kelas: <strong>${classLabel(cls)}</strong></div>
      <hr style="margin:5px 0;border:none;border-top:1px solid #cbd5e1"/>
      <div>Curah Hujan: <strong>${Math.round(rainMm)} mm/thn</strong> (Skor ${rainSc})</div>
      <div>Skor Elevasi: <strong>${ev}</strong> · Skor Lereng: <strong>${sl}</strong></div>
    </div>
  `;
  L.popup().setLatLng(latlng).setContent(html).openOn(state.map);
}

function populateKecSelect() {
  const sel = document.getElementById("kecSelect");
  const sorted = [...state.meta.kecamatan].sort();
  sorted.forEach((name) => {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  });
}

function recomputeAndRender() {
  const { width, height, pixelHa, kecamatan } = state.meta;
  const total = width * height;
  const imgData = state.ctx.createImageData(width, height);
  const data = imgData.data;

  // Counters: [N(1), S3(2), S2(3), S1(4)]
  const globalCounts = [0, 0, 0, 0];
  const kecCounts = kecamatan.map(() => [0, 0, 0, 0]);
  const kecRainSum = new Float64Array(kecamatan.length);
  const kecPixCount = new Uint32Array(kecamatan.length);

  for (let i = 0; i < total; i++) {
    const ev = state.elev[i];
    const sl = state.slope[i];
    const p = i * 4;

    if (ev === 0 || sl === 0) {
      data[p + 3] = 0;
      continue;
    }

    const rainMm = state.activeRain[i];
    const rainSc = reclassifyRain(rainMm);
    const skor = 0.30 * ev + 0.35 * sl + 0.35 * rainSc;
    const cls = scoreToClass(skor);

    globalCounts[cls - 1]++;
    const kid = state.kec[i];
    if (kid < kecamatan.length) {
      kecCounts[kid][cls - 1]++;
      kecRainSum[kid] += rainMm;
      kecPixCount[kid]++;
    }

    let rgb;
    if (state.layerType === "skor_akhir") {
      rgb = colorForScore(skor);
    } else if (state.layerType === "kelas") {
      rgb = colorForClass(cls);
    } else if (state.layerType === "rain_mm") {
      rgb = colorForRainMm(rainMm);
    } else if (state.layerType === "rain_score") {
      rgb = colorForClass(rainSc);
    } else if (state.layerType === "elev_score") {
      rgb = colorForClass(ev);
    } else {
      rgb = colorForClass(sl);
    }

    data[p] = rgb[0];
    data[p + 1] = rgb[1];
    data[p + 2] = rgb[2];
    data[p + 3] = 255;
  }

  state.ctx.putImageData(imgData, 0, 0);
  state.rasterOverlay.setUrl(state.canvas.toDataURL("image/png"));

  renderStats(globalCounts, pixelHa);
  renderKecDetail(kecCounts, kecRainSum, kecPixCount, pixelHa);
  renderLegend();
}

function renderStats(counts, pixelHa) {
  const totalPix = counts[0] + counts[1] + counts[2] + counts[3];
  const totalHa = Math.round(totalPix * pixelHa);
  document.getElementById("totalAreaLabel").textContent = `${totalHa.toLocaleString("id-ID")} ha`;

  const items = [
    { label: "S1 · Sangat Sesuai", count: counts[3], color: "#16a34a" },
    { label: "S2 · Cukup Sesuai", count: counts[2], color: "#84cc16" },
    { label: "S3 · Sesuai Marginal", count: counts[1], color: "#f59e0b" },
    { label: "N · Tidak Sesuai", count: counts[0], color: "#ef4444" },
  ];

  const container = document.getElementById("statsBars");
  container.innerHTML = items
    .map((it) => {
      const pct = totalPix ? ((it.count / totalPix) * 100).toFixed(1) : "0.0";
      const ha = Math.round(it.count * pixelHa).toLocaleString("id-ID");
      return `
        <div class="stat-item">
          <div class="stat-top">
            <span>${it.label}</span>
            <strong>${pct}% (${ha} ha)</strong>
          </div>
          <div class="stat-track">
            <div class="stat-fill" style="width:${pct}%;background:${it.color}"></div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderKecDetail(kecCounts, kecRainSum, kecPixCount, pixelHa) {
  const el = document.getElementById("kecDetail");
  if (state.selectedKec === "ALL") {
    // Show top 5 kecamatan by S1+S2 percentage
    const ranked = state.meta.kecamatan
      .map((name, id) => {
        const c = kecCounts[id];
        const tot = c[0] + c[1] + c[2] + c[3];
        if (!tot) return null;
        const suitablePct = ((c[3] + c[2]) / tot) * 100;
        return { name, suitablePct, avgRain: Math.round(kecRainSum[id] / kecPixCount[id]) };
      })
      .filter(Boolean)
      .sort((a, b) => b.suitablePct - a.suitablePct)
      .slice(0, 5);

    el.innerHTML =
      `<div style="margin-bottom:4px;color:#e2e8f0;font-weight:600;">Top 5 Kecamatan (S1 + S2):</div>` +
      ranked
        .map(
          (r, i) =>
            `<div>${i + 1}. <strong>${r.name}</strong>: ${r.suitablePct.toFixed(1)}% sesuai (hujan ~${r.avgRain} mm)</div>`
        )
        .join("");
    return;
  }

  const kid = state.meta.kecamatan.indexOf(state.selectedKec);
  if (kid === -1) return;
  const c = kecCounts[kid];
  const tot = c[0] + c[1] + c[2] + c[3];
  if (!tot) {
    el.innerHTML = "Tidak ada piksel valid pada kecamatan ini.";
    return;
  }
  const avgRain = Math.round(kecRainSum[kid] / kecPixCount[kid]);
  el.innerHTML = `
    <div>Rata-rata Curah Hujan: <strong>${avgRain.toLocaleString("id-ID")} mm/thn</strong></div>
    <div>S1 (Sangat Sesuai): <strong>${((c[3] / tot) * 100).toFixed(1)}%</strong> (${Math.round(c[3] * pixelHa)} ha)</div>
    <div>S2 (Cukup Sesuai): <strong>${((c[2] / tot) * 100).toFixed(1)}%</strong> (${Math.round(c[2] * pixelHa)} ha)</div>
    <div>S3 (Sesuai Marginal): <strong>${((c[1] / tot) * 100).toFixed(1)}%</strong> (${Math.round(c[1] * pixelHa)} ha)</div>
    <div>N (Tidak Sesuai): <strong>${((c[0] / tot) * 100).toFixed(1)}%</strong> (${Math.round(c[0] * pixelHa)} ha)</div>
  `;
}

function renderLegend() {
  const title = document.getElementById("legendTitle");
  const items = document.getElementById("legendItems");
  const t = state.layerType;

  if (t === "skor_akhir" || t === "kelas") {
    title.textContent = t === "skor_akhir" ? "Skor Akhir Kesesuaian" : "Kelas Kesesuaian Kakao";
    items.innerHTML = `
      <div class="legend-row"><span class="swatch" style="background:#16a34a"></span><span>S1 · Sangat Sesuai (3.25 – 4.00)</span></div>
      <div class="legend-row"><span class="swatch" style="background:#84cc16"></span><span>S2 · Cukup Sesuai (2.50 – 3.25)</span></div>
      <div class="legend-row"><span class="swatch" style="background:#f59e0b"></span><span>S3 · Sesuai Marginal (1.75 – 2.50)</span></div>
      <div class="legend-row"><span class="swatch" style="background:#ef4444"></span><span>N · Tidak Sesuai (1.00 – 1.75)</span></div>
    `;
  } else if (t === "rain_mm") {
    title.textContent = "Curah Hujan (mm/tahun)";
    items.innerHTML = `
      <div class="legend-row"><span class="swatch" style="background:#7dd3fc"></span><span>&lt; 3.000 mm (Kering/Optimal)</span></div>
      <div class="legend-row"><span class="swatch" style="background:#2563eb"></span><span>3.350 – 3.700 mm (Sedang)</span></div>
      <div class="legend-row"><span class="swatch" style="background:#581c87"></span><span>&gt; 3.900 mm (Sangat Tinggi)</span></div>
    `;
  } else {
    title.textContent = "Skor Parameter (1 – 4)";
    items.innerHTML = `
      <div class="legend-row"><span class="swatch" style="background:#16a34a"></span><span>Skor 4 · Sangat Sesuai</span></div>
      <div class="legend-row"><span class="swatch" style="background:#84cc16"></span><span>Skor 3 · Cukup Sesuai</span></div>
      <div class="legend-row"><span class="swatch" style="background:#f59e0b"></span><span>Skor 2 · Sesuai Marginal</span></div>
      <div class="legend-row"><span class="swatch" style="background:#ef4444"></span><span>Skor 1 · Tidak Sesuai</span></div>
    `;
  }
}

// IDW interpolation from Open-Meteo 20 grid points to 600x388 raster
function applyIDWPoints(points) {
  const { width, height, bounds } = state.meta;
  const [[south, west], [north, east]] = bounds;
  const dx = (east - west) / width;
  const dy = (north - south) / height;

  for (let r = 0; r < height; r++) {
    const lat = north - (r + 0.5) * dy;
    const rowOff = r * width;
    for (let c = 0; c < width; c++) {
      const idx = rowOff + c;
      if (state.elev[idx] === 0) continue;
      const lon = west + (c + 0.5) * dx;

      let wSum = 0;
      let vSum = 0;
      for (let k = 0; k < points.length; k++) {
        const p = points[k];
        const dLat = lat - p.lat;
        const dLon = lon - p.lon;
        const d2 = dLat * dLat + dLon * dLon;
        if (d2 < 1e-9) {
          vSum = p.annualMm;
          wSum = 1;
          break;
        }
        const w = 1 / d2; // power = 2
        wSum += w;
        vSum += w * p.annualMm;
      }
      state.activeRain[idx] = vSum / wSum;
    }
  }
}

function renderGridMarkers(points) {
  state.gridMarkersLayer.clearLayers();
  if (!document.getElementById("chkGridPoints").checked || !points) return;

  points.forEach((p) => {
    const marker = L.circleMarker([p.lat, p.lon], {
      radius: 5,
      color: "#ffffff",
      weight: 1.5,
      fillColor: "#38bdf8",
      fillOpacity: 0.9,
    });
    marker.bindPopup(`
      <strong>Titik Grid Open-Meteo</strong><br/>
      Koordinat: ${p.lat.toFixed(2)}, ${p.lon.toFixed(2)}<br/>
      Curah Hujan 365 Hari: <strong>${p.annualMm.toLocaleString("id-ID")} mm/thn</strong><br/>
      30 Hari Terakhir: <strong>${p.last30dMm} mm</strong><br/>
      Hari Ini: <strong>${p.todayMm} mm</strong> (${p.currentMmHr} mm/jam)<br/>
      Suhu Saat Ini: <strong>${p.tempC ?? "-"} °C</strong>
    `);
    marker.addTo(state.gridMarkersLayer);
  });
}

async function fetchRealtimeRainfall(forceRefresh = false) {
  const btn = document.getElementById("btnFetchRealtime");
  const statusEl = document.getElementById("rtStatus");
  btn.disabled = true;
  statusEl.textContent = "Mengambil data Open-Meteo...";

  try {
    const resp = await fetch(`/api/rainfall${forceRefresh ? "?refresh=1" : ""}`);
    const data = await resp.json();
    if (!data.ok) throw new Error(data.error || "API error");

    state.realtimeData = data;
    applyIDWPoints(data.points);
    renderGridMarkers(data.points);
    recomputeAndRender();

    statusEl.textContent = "Tersinkronisasi (Live)";
    document.getElementById("rtAvgMm").textContent =
      `${data.summary.avgAnnualMm.toLocaleString("id-ID")} mm/thn`;
    document.getElementById("rtUpdated").textContent = new Date(
      data.updatedAt
    ).toLocaleString("id-ID");
  } catch (err) {
    statusEl.textContent = `Gagal: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

function applyBaseline() {
  for (let i = 0; i < state.activeRain.length; i++) {
    state.activeRain[i] = state.chirpsBase[i];
  }
  state.gridMarkersLayer.clearLayers();
  recomputeAndRender();
}

function applyManualOffset(offsetMm) {
  for (let i = 0; i < state.activeRain.length; i++) {
    if (state.elev[i] === 0) continue;
    state.activeRain[i] = Math.max(0, state.chirpsBase[i] + offsetMm);
  }
  recomputeAndRender();
}

function applyManualUniform(mm) {
  for (let i = 0; i < state.activeRain.length; i++) {
    if (state.elev[i] === 0) continue;
    state.activeRain[i] = mm;
  }
  recomputeAndRender();
}

function float32ToBase64(float32Arr) {
  const bytes = new Uint8Array(
    float32Arr.buffer,
    float32Arr.byteOffset,
    float32Arr.byteLength
  );
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToFloat32(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Float32Array(bytes.buffer);
}

function formatShortDate(iso) {
  try {
    return new Date(iso).toLocaleString("id-ID", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso || "-";
  }
}

async function loadGeoTiffHistory() {
  const listEl = document.getElementById("geotiffHistoryList");
  if (!listEl) return;
  listEl.innerHTML = '<div class="hint">Memuat riwayat dari database...</div>';

  try {
    const resp = await fetch("/api/geotiff");
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      listEl.innerHTML = `<div class="hint">${data.error || "Database belum tersedia."}</div>`;
      return;
    }

    if (!data.items || !data.items.length) {
      listEl.innerHTML = '<div class="hint">Belum ada file .tif tersimpan di database.</div>';
      return;
    }

    listEl.innerHTML = "";
    for (const item of data.items) {
      const row = document.createElement("div");
      row.className = "geotiff-item";

      const info = document.createElement("div");
      info.className = "geotiff-item-info";

      const name = document.createElement("div");
      name.className = "geotiff-item-name";
      name.title = item.filename;
      name.textContent = item.filename;

      const meta = document.createElement("div");
      meta.className = "geotiff-item-meta";
      const avgText = item.avgMm !== null ? `${Math.round(item.avgMm)} mm` : "-";
      meta.textContent = `${item.tiffWidth}×${item.tiffHeight} · Avg ${avgText} · ${formatShortDate(item.createdAt)}`;

      info.appendChild(name);
      info.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "geotiff-item-actions";

      const btnLoad = document.createElement("button");
      btnLoad.type = "button";
      btnLoad.className = "btn-mini";
      btnLoad.textContent = "Muat";
      btnLoad.addEventListener("click", () => loadSavedGeoTiff(item.id));

      const btnDel = document.createElement("button");
      btnDel.type = "button";
      btnDel.className = "btn-mini danger";
      btnDel.textContent = "Hapus";
      btnDel.addEventListener("click", () => deleteSavedGeoTiff(item.id, item.filename));

      actions.appendChild(btnLoad);
      actions.appendChild(btnDel);

      row.appendChild(info);
      row.appendChild(actions);
      listEl.appendChild(row);
    }
  } catch (err) {
    listEl.innerHTML = `<div class="hint">Gagal memuat riwayat: ${err.message}</div>`;
  }
}

async function loadSavedGeoTiff(id) {
  const statusEl = document.getElementById("geotiffStatus");
  statusEl.textContent = "Mengambil raster GeoTIFF dari database...";
  try {
    const resp = await fetch(`/api/geotiff?id=${encodeURIComponent(id)}`);
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "Gagal mengambil data GeoTIFF.");
    }

    const decoded = base64ToFloat32(data.item.rasterBase64);
    if (decoded.length !== state.activeRain.length) {
      throw new Error(
        `Ukuran raster (${decoded.length}) tidak cocok dengan grid aktif (${state.activeRain.length}).`
      );
    }

    state.activeRain.set(decoded);
    recomputeAndRender();
    statusEl.textContent = `Dimuat dari DB: ${data.item.filename} (${data.item.tiffWidth}×${data.item.tiffHeight} px).`;
  } catch (err) {
    statusEl.textContent = `Gagal memuat dari DB: ${err.message}`;
  }
}

async function deleteSavedGeoTiff(id, filename) {
  const statusEl = document.getElementById("geotiffStatus");
  try {
    const resp = await fetch(`/api/geotiff?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      throw new Error(data.error || "Gagal menghapus data.");
    }
    statusEl.textContent = `Terhapus dari DB: ${filename}`;
    loadGeoTiffHistory();
  } catch (err) {
    statusEl.textContent = `Gagal menghapus: ${err.message}`;
  }
}

async function handleGeoTiffUpload(file) {
  const statusEl = document.getElementById("geotiffStatus");
  statusEl.textContent = "Membaca file GeoTIFF...";
  try {
    const buf = await file.arrayBuffer();
    const tiff = await GeoTIFF.fromArrayBuffer(buf);
    const image = await tiff.getImage();
    const rasters = await image.readRasters();
    const band = rasters[0];
    const tWidth = image.getWidth();
    const tHeight = image.getHeight();
    const bbox = image.getBoundingBox(); // [minX, minY, maxX, maxY]

    const { width, height, bounds } = state.meta;
    const [[south, west], [north, east]] = bounds;
    const dx = (east - west) / width;
    const dy = (north - south) / height;

    // Check if bbox looks like EPSG:4326 (lon ~ 103..105, lat ~ -6..-4)
    const isLatLon = bbox[0] > 90 && bbox[0] < 150 && bbox[1] > -15 && bbox[1] < 10;

    let minMm = Infinity;
    let maxMm = -Infinity;
    let sumMm = 0;
    let validPixels = 0;

    for (let r = 0; r < height; r++) {
      const lat = north - (r + 0.5) * dy;
      const rowOff = r * width;
      for (let c = 0; c < width; c++) {
        const idx = rowOff + c;
        if (state.elev[idx] === 0) continue;

        let tx, ty;
        if (isLatLon) {
          const lon = west + (c + 0.5) * dx;
          tx = Math.floor(((lon - bbox[0]) / (bbox[2] - bbox[0])) * tWidth);
          ty = Math.floor(((bbox[3] - lat) / (bbox[3] - bbox[1])) * tHeight);
        } else {
          // Fallback: map normalized extent
          tx = Math.floor((c / width) * tWidth);
          ty = Math.floor((r / height) * tHeight);
        }

        if (tx >= 0 && tx < tWidth && ty >= 0 && ty < tHeight) {
          const val = band[ty * tWidth + tx];
          if (val > 0 && Number.isFinite(val)) {
            state.activeRain[idx] = val;
            if (val < minMm) minMm = val;
            if (val > maxMm) maxMm = val;
            sumMm += val;
            validPixels++;
          }
        }
      }
    }

    recomputeAndRender();
    statusEl.textContent = `Berhasil memuat ${file.name} (${tWidth}×${tHeight} px). Menyimpan ke database...`;

    const resp = await fetch("/api/geotiff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: file.name,
        fileSize: file.size,
        tiffWidth: tWidth,
        tiffHeight: tHeight,
        gridWidth: width,
        gridHeight: height,
        bbox,
        isLatLon,
        minMm: validPixels ? minMm : null,
        maxMm: validPixels ? maxMm : null,
        avgMm: validPixels ? sumMm / validPixels : null,
        validPixels,
        rasterBase64: float32ToBase64(state.activeRain),
      }),
    });

    const saved = await resp.json();
    if (!resp.ok || !saved.ok) {
      statusEl.textContent = `Dimuat di browser (${tWidth}×${tHeight} px), tetapi gagal simpan ke DB: ${saved.error || resp.status}`;
      return;
    }

    statusEl.textContent = `Tersimpan ke DB: ${file.name} (${tWidth}×${tHeight} px, ID #${saved.item.id}).`;
    loadGeoTiffHistory();
  } catch (err) {
    statusEl.textContent = `Gagal membaca GeoTIFF: ${err.message}`;
  }
}

function updateModeBadge() {
  const badge = document.getElementById("modeBadge");
  badge.className = "status-pill";
  if (state.rainMode === "baseline") {
    badge.textContent = "BASELINE";
  } else if (state.rainMode === "realtime") {
    badge.textContent = "LIVE · REAL-TIME";
    badge.classList.add("live");
  } else {
    badge.textContent = "SIMULASI";
    badge.classList.add("sim");
  }
}

function setupAutoRefresh() {
  if (state.autoRefreshTimer) {
    clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
  const enabled = document.getElementById("chkAutoRefresh").checked;
  if (enabled && state.rainMode === "realtime") {
    state.autoRefreshTimer = setInterval(() => fetchRealtimeRainfall(true), 5 * 60 * 1000);
  }
}

function bindEvents() {
  // Mode tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.rainMode = btn.dataset.mode;

      document.querySelectorAll(".mode-panel").forEach((p) => p.classList.add("hidden"));
      document.getElementById(`panel-${state.rainMode}`).classList.remove("hidden");
      updateModeBadge();

      if (state.rainMode === "baseline") {
        applyBaseline();
      } else if (state.rainMode === "realtime") {
        if (state.realtimeData) {
          applyIDWPoints(state.realtimeData.points);
          renderGridMarkers(state.realtimeData.points);
          recomputeAndRender();
        } else {
          fetchRealtimeRainfall(false);
        }
        setupAutoRefresh();
      } else if (state.rainMode === "manual") {
        state.gridMarkersLayer.clearLayers();
        if (state.simType === "offset") {
          applyManualOffset(Number(document.getElementById("sliderOffset").value));
        } else if (state.simType === "uniform") {
          applyManualUniform(Number(document.getElementById("sliderUniform").value));
        }
      }
    });
  });

  // Simulation sub-tabs
  document.querySelectorAll(".sub-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".sub-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.simType = btn.dataset.sim;
      document.querySelectorAll(".sim-sub").forEach((s) => s.classList.add("hidden"));
      document.getElementById(`sim-${state.simType}`).classList.remove("hidden");

      if (state.simType === "offset") {
        applyManualOffset(Number(document.getElementById("sliderOffset").value));
      } else if (state.simType === "uniform") {
        applyManualUniform(Number(document.getElementById("sliderUniform").value));
      } else if (state.simType === "geotiff") {
        loadGeoTiffHistory();
      }
    });
  });

  // Offset slider & presets
  const sliderOffset = document.getElementById("sliderOffset");
  sliderOffset.addEventListener("input", () => {
    const v = Number(sliderOffset.value);
    document.getElementById("offsetVal").textContent = `${v >= 0 ? "+" : ""}${v} mm/thn`;
    applyManualOffset(v);
  });
  document.querySelectorAll("[data-offset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      sliderOffset.value = btn.dataset.offset;
      sliderOffset.dispatchEvent(new Event("input"));
    });
  });

  // Uniform slider & presets
  const sliderUniform = document.getElementById("sliderUniform");
  sliderUniform.addEventListener("input", () => {
    const v = Number(sliderUniform.value);
    document.getElementById("uniformVal").textContent = `${v} mm/thn`;
    applyManualUniform(v);
  });
  document.querySelectorAll("[data-uniform]").forEach((btn) => {
    btn.addEventListener("click", () => {
      sliderUniform.value = btn.dataset.uniform;
      sliderUniform.dispatchEvent(new Event("input"));
    });
  });

  // GeoTIFF upload & history
  document.getElementById("fileGeotiff").addEventListener("change", (e) => {
    if (e.target.files && e.target.files[0]) {
      handleGeoTiffUpload(e.target.files[0]);
    }
  });
  document.getElementById("btnRefreshGeotiff").addEventListener("click", loadGeoTiffHistory);

  // Realtime controls
  document.getElementById("btnFetchRealtime").addEventListener("click", () => {
    fetchRealtimeRainfall(true);
  });
  document.getElementById("chkAutoRefresh").addEventListener("change", setupAutoRefresh);

  // Layer & opacity
  document.getElementById("layerSelect").addEventListener("change", (e) => {
    state.layerType = e.target.value;
    recomputeAndRender();
  });
  document.getElementById("sliderOpacity").addEventListener("input", (e) => {
    const v = Number(e.target.value);
    document.getElementById("opacityVal").textContent = `${v}%`;
    state.rasterOverlay.setOpacity(v / 100);
  });

  // Toggles
  document.getElementById("chkKecamatan").addEventListener("change", (e) => {
    if (e.target.checked) state.kecLayer.addTo(state.map);
    else state.map.removeLayer(state.kecLayer);
  });
  document.getElementById("chkGridPoints").addEventListener("change", () => {
    if (state.realtimeData && state.rainMode === "realtime") {
      renderGridMarkers(state.realtimeData.points);
    }
  });

  // Kecamatan selector
  document.getElementById("kecSelect").addEventListener("change", (e) => {
    state.selectedKec = e.target.value;
    recomputeAndRender();
    if (state.selectedKec !== "ALL") {
      state.kecLayer.eachLayer((lyr) => {
        if (lyr.feature.properties.name === state.selectedKec) {
          state.map.fitBounds(lyr.getBounds(), { padding: [30, 30] });
        }
      });
    } else {
      state.map.fitBounds(state.meta.bounds, { padding: [20, 20] });
    }
  });

  // Mobile sidebar toggle
  document.getElementById("btnToggleSidebar").addEventListener("click", () => {
    document.getElementById("sidebar").classList.toggle("collapsed");
  });
}

init().catch((err) => {
  console.error(err);
  alert("Gagal memuat data WebGIS: " + err.message);
});
