
const MODEL = "gemini-3.5-flash-lite";

const ALLOWED_ORIGINS = [
  "https://thebionex.pages.dev"
];

const FIRMS_SOURCE = "VIIRS_SNPP_NRT";
const FIRMS_DAYS = 5;
const FIRMS_RADIUS_KM = 25;

const MAX_REQUEST_SIZE = 100000;

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };

  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

function json(data, status = 200, origin = "") {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function validPublicUrl(value) {
  try {
    const url = new URL(value);

    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    if (url.port && url.port !== "443") return false;

    const host = url.hostname.toLowerCase();

    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "0.0.0.0"
    ) {
      return false;
    }

    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      const parts = host.split(".").map(Number);

      if (
        parts[0] === 10 ||
        parts[0] === 127 ||
        parts[0] === 0 ||
        (parts[0] === 169 && parts[1] === 254) ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168)
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

async function readJson(request) {
  const contentLength = Number(
    request.headers.get("Content-Length") || 0
  );

  if (contentLength > MAX_REQUEST_SIZE) {
    throw new Error("Request is too large.");
  }

  const text = await request.text();

  if (text.length > MAX_REQUEST_SIZE) {
    throw new Error("Request is too large.");
  }

  return JSON.parse(text);
}

/* ==========================================
   GEMINI
========================================== */

async function callGemini(
  env,
  prompt,
  options = {}
) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }

  const tools = [];

  if (options.search) {
    tools.push({
      google_search: {}
    });
  }

  if (options.urlContext) {
    tools.push({
      url_context: {}
    });
  }

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt }
            ]
          }
        ],
        ...(tools.length ? { tools } : {}),
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 2200
        }
      }),
      signal: AbortSignal.timeout(60000)
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data?.error?.message || "Gemini request failed."
    );
  }

  const parts =
    data?.candidates?.[0]?.content?.parts || [];

  const text = parts
    .map(part => part.text || "")
    .join("\n")
    .trim();

  if (!text) {
    throw new Error("Gemini returned an empty response.");
  }

  return {
    text,
    raw: data
  };
}

/* ==========================================
   SOURCE EXTRACTION
========================================== */

function getGeminiSources(data, fallbackUrls = []) {
  const sources = [];

  const metadata =
    data?.candidates?.[0]?.groundingMetadata;

  const chunks = metadata?.groundingChunks || [];

  for (const chunk of chunks) {
    const web = chunk.web;

    if (web?.uri) {
      sources.push({
        name: web.title || web.uri,
        url: web.uri
      });
    }
  }

  for (const url of fallbackUrls) {
    sources.push({
      name: url,
      url
    });
  }

  const unique = new Map();

  for (const source of sources) {
    if (
      source.url &&
      validPublicUrl(source.url)
    ) {
      unique.set(source.url, source);
    }
  }

  return [...unique.values()].slice(0, 15);
}

/* ==========================================
   SUPABASE
========================================== */

async function saveSourceCheck(env, record) {
  if (
    !env.SUPABASE_URL ||
    !env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return false;
  }

  const baseUrl = env.SUPABASE_URL.replace(/\/+$/, "");

  const response = await fetch(
    `${baseUrl}/rest/v1/source_checks`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": env.SUPABASE_SERVICE_ROLE_KEY,
        "Authorization":
          `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        "Prefer": "return=minimal"
      },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    const errorText = await response.text();

    throw new Error(
      `Supabase save failed: ${errorText}`
    );
  }

  return true;
}

/* ==========================================
   1. SOURCE CHECKER
========================================== */

async function handleSources(request, env, origin) {
  let body;

  try {
    body = await readJson(request);
  } catch {
    return json({
      error: "Invalid JSON request."
    }, 400, origin);
  }

  const url = body?.urls?.[0];

  const question =
    typeof body?.question === "string"
      ? body.question.slice(0, 3000)
      : "Summarize this source and explain its relevance to mangrove conservation and coastal light pollution.";

  if (!url || !validPublicUrl(url)) {
    return json({
      error: "Please provide a valid public HTTPS source URL."
    }, 400, origin);
  }

  try {
    const result = await callGemini(
      env,
      `${question}

Analyze this source carefully.

Separate verified facts from claims.
Do not invent information.
Explain its relevance to mangrove conservation,
coastal ecosystems, and artificial light at night.

Mention limitations and uncertainty.

Source URL: ${url}`,
      {
        urlContext: true
      }
    );

    const sources = getGeminiSources(
      result.raw,
      [url]
    );

    let saved = false;
    let saveWarning = null;

    try {
      saved = await saveSourceCheck(env, {
        source_url: url,
        question,
        answer: result.text,
        sources,
        status: "completed"
      });
    } catch (error) {
      saveWarning = error.message;
    }

    return json({
      success: true,
      answer: result.text,
      sources,
      saved,
      ...(saveWarning ? { saveWarning } : {})
    }, 200, origin);

  } catch (error) {
    return json({
      error: error.message || "Source check failed."
    }, 502, origin);
  }
}

/* ==========================================
   2. REPORT GENERATOR
========================================== */

async function handleReport(request, env, origin) {
  let body;

  try {
    body = await readJson(request);
  } catch {
    return json({
      error: "Invalid JSON request."
    }, 400, origin);
  }

  const sites = body?.sites;

  if (
    !Array.isArray(sites) ||
    sites.length < 1 ||
    sites.length > 100
  ) {
    return json({
      error: "Provide between 1 and 100 site readings."
    }, 400, origin);
  }

  for (const site of sites) {
    if (
      typeof site.name !== "string" ||
      !Number.isFinite(Number(site.before)) ||
      !Number.isFinite(Number(site.now))
    ) {
      return json({
        error: "Each site needs a name, previous reading, and current reading."
      }, 400, origin);
    }
  }

  const question =
    typeof body.question === "string"
      ? body.question.slice(0, 12000)
      : "Create a clear environmental monitoring report.";

  const siteText = sites.map((site, index) => {
    const before = Number(site.before);
    const now = Number(site.now);

    const change = before !== 0
      ? ((now - before) / Math.abs(before)) * 100
      : null;

    return `
SITE ${index + 1}: ${site.name}
Previous reading: ${before}
Current reading: ${now}
Percentage change: ${
      change === null
        ? "Not calculable"
        : change.toFixed(1) + "%"
    }
Flagged by prototype: ${Boolean(site.flagged)}
`;
  }).join("\n");

  try {
    const result = await callGemini(
      env,
      `You are assisting with a student environmental monitoring report.

USER REPORT REQUEST:
${question}

SITE READINGS:
${siteText}

Write a structured report containing:

1. Executive summary
2. Key observations
3. Sites requiring further investigation
4. Possible explanations
5. Limitations
6. Recommended next steps

IMPORTANT:
- Do not claim readings prove ecological damage.
- Do not invent measurements or sources.
- Explain that prototype flagging is not an official scientific threshold.
- Separate measured data from possible explanations.
- Use clear language suitable for a school science project.`
    );

    return json({
      success: true,
      report: result.text
    }, 200, origin);

  } catch (error) {
    return json({
      error: error.message || "Report generation failed."
    }, 502, origin);
  }
}

/* ==========================================
   3. NASA FIRMS CSV HELPERS
========================================== */

function parseCsvLine(line) {
  const result = [];
  let current = "";
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      result.push(current);
      current = "";
    } else {
      current += char;
    }
  }

  result.push(current);

  return result;
}

function parseCsv(text) {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0])
    .map(header => header.trim());

  return lines.slice(1).map(line => {
    const values = parseCsvLine(line);
    const row = {};

    headers.forEach((header, index) => {
      row[header] = values[index] ?? "";
    });

    return row;
  });
}

function distanceKm(lat1, lon1, lat2, lon2) {
  const radians = value => value * Math.PI / 180;
  const earthRadius = 6371;

  const dLat = radians(lat2 - lat1);
  const dLon = radians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) *
    Math.cos(radians(lat2)) *
    Math.sin(dLon / 2) ** 2;

  return 2 * earthRadius *
    Math.atan2(
      Math.sqrt(a),
      Math.sqrt(1 - a)
    );
}

function validCoordinates(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

/* ==========================================
   4. NASA FIRMS API
========================================== */

async function getFirmsDetections(env, lat, lon) {
  if (!env.NASA_FIRMS_API_KEY) {
    return {
      available: false,
      warning: "NASA_FIRMS_API_KEY is not configured.",
      detections: []
    };
  }

  const offset = 0.25;

  const west = Math.max(-180, lon - offset);
  const east = Math.min(180, lon + offset);
  const south = Math.max(-90, lat - offset);
  const north = Math.min(90, lat + offset);

  const area = [
    west,
    south,
    east,
    north
  ].join(",");

  const url =
    "https://firms.modaps.eosdis.nasa.gov/api/area/csv/" +
    `${encodeURIComponent(env.NASA_FIRMS_API_KEY)}/` +
    `${FIRMS_SOURCE}/${area}/${FIRMS_DAYS}`;

  const response = await fetch(url, {
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) {
    throw new Error(
      `NASA FIRMS returned HTTP ${response.status}.`
    );
  }

  const csv = await response.text();

  if (
    csv.toLowerCase().includes("invalid map key")
  ) {
    throw new Error(
      "NASA FIRMS did not accept the supplied API key."
    );
  }

  const rows = parseCsv(csv);

  const detections = rows
    .map(row => {
      const fireLat = Number(row.latitude);
      const fireLon = Number(row.longitude);

      if (!validCoordinates(fireLat, fireLon)) {
        return null;
      }

      const distance = distanceKm(
        lat,
        lon,
        fireLat,
        fireLon
      );

      return {
        latitude: fireLat,
        longitude: fireLon,
        date: row.acq_date || null,
        time: row.acq_time || null,
        confidence: row.confidence || "not provided",
        satellite: row.satellite || "not provided",
        distanceKm: Number(distance.toFixed(2))
      };
    })
    .filter(item =>
      item && item.distanceKm <= FIRMS_RADIUS_KM
    )
    .sort((a, b) =>
      a.distanceKm - b.distanceKm
    );

  return {
    available: true,
    source: FIRMS_SOURCE,
    daysQueried: FIRMS_DAYS,
    radiusKm: FIRMS_RADIUS_KM,
    detections
  };
}

/* ==========================================
   5. LIVE THREAT SCAN
========================================== */

async function handleThreatScan(request, env, origin) {
  let body;

  try {
    body = await readJson(request);
  } catch {
    return json({
      error: "Invalid JSON request."
    }, 400, origin);
  }

  const site = body?.site;

  if (
    !site ||
    typeof site.name !== "string" ||
    !Number.isFinite(Number(site.before)) ||
    !Number.isFinite(Number(site.now))
  ) {
    return json({
      error: "Provide a site name, previous reading, and current reading."
    }, 400, origin);
  }

  const lat =
    site.lat === null || site.lat === undefined
      ? null
      : Number(site.lat);

  const lon =
    site.lon === null || site.lon === undefined
      ? null
      : Number(site.lon);

  const hasCoordinates =
    lat !== null &&
    lon !== null &&
    validCoordinates(lat, lon);

  if (
    (lat !== null || lon !== null) &&
    !hasCoordinates
  ) {
    return json({
      error: "The site's latitude or longitude is invalid."
    }, 400, origin);
  }

  const extraUrl = body.extraUrl;

  if (
    extraUrl &&
    !validPublicUrl(extraUrl)
  ) {
    return json({
      error: "Additional source must be a valid public HTTPS URL."
    }, 400, origin);
  }

  let firms = {
    available: false,
    warning: hasCoordinates
      ? "NASA FIRMS data is unavailable."
      : "No coordinates supplied, so nearby fire detections could not be checked.",
    detections: []
  };

  if (hasCoordinates) {
    try {
      firms = await getFirmsDetections(
        env,
        lat,
        lon
      );
    } catch (error) {
      firms = {
        available: false,
        warning: error.message,
        detections: []
      };
    }
  }

  const before = Number(site.before);
  const now = Number(site.now);

  const change = before !== 0
    ? ((now - before) / Math.abs(before)) * 100
    : null;

  const standardSources = [
    {
      name: "NASA FIRMS active fire data",
      url: "https://firms.modaps.eosdis.nasa.gov/"
    },
    {
      name: "NASA Black Marble night lights",
      url: "https://blackmarble.gsfc.nasa.gov/"
    },
    {
      name: "Global Mangrove Watch",
      url: "https://www.globalmangrovewatch.org/"
    }
  ];

  if (extraUrl) {
    standardSources.push({
      name: "Additional user-provided source",
      url: extraUrl
    });
  }

  const prompt = `
You are assisting a student environmental screening prototype.

SITE:
${site.name}

PREVIOUS LIGHT READING:
${before}

CURRENT LIGHT READING:
${now}

PERCENTAGE CHANGE:
${
  change === null
    ? "Not calculable"
    : change.toFixed(1) + "%"
}

FLAGGED:
${Boolean(site.flagged)}

LOCATION:
${
  hasCoordinates
    ? `Latitude ${lat}, Longitude ${lon}`
    : "Coordinates not supplied"
}

NASA FIRMS DATA:
${JSON.stringify(firms, null, 2)}

ADDITIONAL SOURCE:
${extraUrl || "None"}

Search for relevant and reliable environmental information.
Use the supplied satellite data and any available search results
to prepare a careful environmental screening summary.

Include:

1. What the supplied light readings show.
2. Whether NASA FIRMS returned nearby satellite fire detections.
3. What those detections might mean.
4. Relevant mangrove and artificial-light context.
5. Recommended human follow-up checks.
6. Data limitations and uncertainty.

STRICT RULES:

- NASA FIRMS detects satellite fire hotspots, not light pollution.
- Fire detections do not prove mangrove damage.
- Do not claim that the site is safe or unsafe from this scan alone.
- Do not invent live data or citations.
- Clearly identify unavailable data.
- The prototype flagging rule is not an official scientific threshold.
- Separate measurements, satellite detections and interpretation.
- Use clear language suitable for a school science project.
`;

  try {
    const result = await callGemini(
      env,
      prompt,
      {
        search: true,
        urlContext: Boolean(extraUrl)
      }
    );

    const searchSources = getGeminiSources(
      result.raw,
      extraUrl ? [extraUrl] : []
    );

    const combinedSources = [
      ...standardSources,
      ...searchSources
    ];

    const uniqueSources = [
      ...new Map(
        combinedSources.map(source => [
          source.url,
          source
        ])
      ).values()
    ];

    let saved = false;
    let saveWarning = null;

    try {
      saved = await saveSourceCheck(env, {
        source_url: extraUrl || standardSources[0].url,
        question: `Threat scan for ${site.name}`,
        answer: result.text,
        sources: uniqueSources,
        status: "threat_scan_completed"
      });
    } catch (error) {
      saveWarning = error.message;
    }

    return json({
      success: true,
      report: result.text,
      sources: uniqueSources,
      firms,
      saved,
      ...(firms.warning ? {
        warning: firms.warning
      } : {}),
      ...(saveWarning ? {
        saveWarning
      } : {})
    }, 200, origin);

  } catch (error) {
    return json({
      error: error.message || "Threat scan failed.",
      firms
    }, 502, origin);
  }
}

/* ==========================================
   6. MAIN WORKER ROUTER
========================================== */

export default {
  async fetch(request, env) {
    const origin =
      request.headers.get("Origin") || "";

    const url = new URL(request.url);

    if (
      origin &&
      !ALLOWED_ORIGINS.includes(origin)
    ) {
      return json({
        error: "This website is not allowed to access the service."
      }, 403, origin);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin)
      });
    }

    if (
      request.method === "GET" &&
      url.pathname === "/"
    ) {
      return json({
        status: "online",
        service: "Mangrove Light Watch source checker",
        model: MODEL,
        website: "https://thebionex.pages.dev",
        endpoints: [
          "POST /api/sources",
          "POST /api/report",
          "POST /api/threat-scan"
        ]
      }, 200, origin);
    }

    if (request.method !== "POST") {
      return json({
        error: "Method not allowed."
      }, 405, origin);
    }

    if (url.pathname === "/api/sources") {
      return handleSources(request, env, origin);
    }

    if (url.pathname === "/api/report") {
      return handleReport(request, env, origin);
    }

    if (url.pathname === "/api/threat-scan") {
      return handleThreatScan(request, env, origin);
    }

    return json({
      error: "Endpoint not found."
    }, 404, origin);
  }
};
