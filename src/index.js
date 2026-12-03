// PawNest - Worker principal
//
// 1) API pública de solo lectura (/api/categories, /api/products, /api/products/:id)
// 2) Acceso administrativo con GitHub App (/auth/login, /auth/callback, /auth/logout)
// 3) /api/admin/me protegido por sesión (las demás rutas admin llegan en la fase 7.2)
//
// Formato de respuestas de /api:
//   éxito: { "success": true, ... }
//   error: { "success": false, "error": { "code": "...", "message": "..." } }
// Todas las respuestas de /api y /auth llevan "Cache-Control: no-store".
//
// Secretos requeridos (se configuran en Cloudflare, nunca en este archivo):
//   GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, ADMIN_GITHUB_IDS

const LANGUAGES = ["en", "es"];
const SPECIES = ["dog", "cat"];
const SEGMENTS = ["budget", "mid_range", "premium"];
const SORTS = ["name", "price_asc", "price_desc"];

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 60;
const MAX_PAGE = 10000;
const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 100;

// Sesiones administrativas
const SESSION_COOKIE = "__Host-pawnest_session";
const OAUTH_COOKIE = "__Host-pawnest_oauth";
const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60; // caducidad absoluta: 8 horas
const SESSION_IDLE_SECONDS = 2 * 60 * 60; // inactividad máxima: 2 horas
const SESSION_TOUCH_SECONDS = 5 * 60; // actualiza la actividad como máximo cada 5 minutos
const OAUTH_COOKIE_MAX_AGE_SECONDS = 10 * 60; // el inicio de sesión debe completarse en 10 min
const POST_LOGIN_REDIRECT = "/api/admin/me"; // en la fase 7.4 pasará a ser el panel

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff"
};

function jsonSuccess(data) {
  return Response.json({ success: true, ...data }, { status: 200, headers: BASE_HEADERS });
}

function jsonError(status, code, message, extraHeaders = {}) {
  return Response.json(
    { success: false, error: { code, message } },
    { status, headers: { ...BASE_HEADERS, ...extraHeaders } }
  );
}

/* =====================================================================
   Validación de parámetros (API pública)
   ===================================================================== */

function parseLanguage(params) {
  const value = params.get("lang");
  if (value === null) return "en";
  if (LANGUAGES.includes(value)) return value;
  throw new ApiError(400, "INVALID_PARAMETER", "Parameter 'lang' must be 'en' or 'es'.");
}

function parseChoice(params, name, allowed) {
  const value = params.get(name);
  if (value === null || value === "") return null;
  if (allowed.includes(value)) return value;
  throw new ApiError(
    400,
    "INVALID_PARAMETER",
    `Parameter '${name}' must be one of: ${allowed.join(", ")}.`
  );
}

function parseCategory(params) {
  const value = params.get("category");
  if (value === null || value === "") return null;
  if (/^[a-z0-9-]{1,64}$/.test(value)) return value;
  throw new ApiError(400, "INVALID_PARAMETER", "Parameter 'category' is not a valid category slug.");
}

function parseFeatured(params) {
  const value = params.get("featured");
  if (value === null || value === "") return false;
  if (value === "1") return true;
  throw new ApiError(400, "INVALID_PARAMETER", "Parameter 'featured' must be 1 when provided.");
}

function parseSearch(params) {
  const raw = params.get("q");
  if (raw === null) return null;
  const value = raw.trim();
  if (value === "") return null;
  if (value.length < MIN_QUERY_LENGTH || value.length > MAX_QUERY_LENGTH) {
    throw new ApiError(
      400,
      "INVALID_PARAMETER",
      `Parameter 'q' must have between ${MIN_QUERY_LENGTH} and ${MAX_QUERY_LENGTH} characters.`
    );
  }
  return value;
}

function parseInteger(params, name, defaultValue, min, max) {
  const raw = params.get(name);
  if (raw === null || raw === "") return defaultValue;
  if (!/^[0-9]{1,6}$/.test(raw)) {
    throw new ApiError(400, "INVALID_PARAMETER", `Parameter '${name}' must be a whole number.`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new ApiError(
      400,
      "INVALID_PARAMETER",
      `Parameter '${name}' must be between ${min} and ${max}.`
    );
  }
  return value;
}

/* =====================================================================
   Utilidades de la API pública
   ===================================================================== */

function escapeLike(text) {
  return text.replace(/[\\%_]/g, (character) => "\\" + character);
}

function safeUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value) ? value : null;
}

// Los nombres de columna se construyen SOLO con valores de la lista LANGUAGES.
function columns(lang) {
  return {
    name: `p.name_${lang}`,
    short: `p.short_description_${lang}`,
    description: `p.description_${lang}`,
    alt: `p.image_alt_${lang}`,
    categoryName: `c.name_${lang}`
  };
}

const PRODUCT_FROM = `
  FROM products p
  LEFT JOIN categories c ON c.id = p.category_id
`;

function productSelect(lang, includeDescription) {
  const col = columns(lang);
  return `
    SELECT
      p.id,
      ${col.name} AS name,
      ${col.short} AS short_description,
      ${includeDescription ? `${col.description} AS description,` : ""}
      p.price_cents,
      p.price_segment,
      p.price_checked_at,
      p.retailer_name,
      p.affiliate_url,
      p.image_key,
      ${col.alt} AS image_alt,
      p.is_featured,
      c.id AS category_id,
      c.slug AS category_slug,
      ${col.categoryName} AS category_name,
      (SELECT group_concat(ps.species) FROM product_species ps WHERE ps.product_id = p.id) AS species
  `;
}

function formatProduct(row, includeDescription) {
  const species = row.species ? row.species.split(",").sort() : [];
  const product = {
    id: row.id,
    name: row.name,
    short_description: row.short_description,
    species,
    category: row.category_id
      ? { id: row.category_id, slug: row.category_slug, name: row.category_name }
      : null,
    price_cents: row.price_cents,
    price_segment: row.price_segment,
    price_checked_at: row.price_checked_at,
    retailer_name: row.retailer_name,
    affiliate_url: safeUrl(row.affiliate_url),
    image_url: row.image_key ? `/images/${encodeURIComponent(row.image_key)}` : null,
    image_alt: row.image_alt,
    is_featured: row.is_featured === 1
  };
  if (includeDescription) {
    product.description = row.description;
  }
  return product;
}

/* =====================================================================
   Rutas públicas
   ===================================================================== */

async function getCategories(url, env) {
  const lang = parseLanguage(url.searchParams);

  const result = await env.DB.prepare(
    `SELECT id, name_en, name_es, slug, display_order
     FROM categories
     WHERE is_active = 1
     ORDER BY display_order ASC`
  ).all();

  const categories = (result.results || []).map((category) => ({
    id: category.id,
    name: lang === "es" ? category.name_es : category.name_en,
    slug: category.slug,
    display_order: category.display_order
  }));

  return jsonSuccess({ language: lang, categories });
}

async function getProducts(url, env) {
  const params = url.searchParams;

  const lang = parseLanguage(params);
  const species = parseChoice(params, "species", SPECIES);
  const category = parseCategory(params);
  const segment = parseChoice(params, "segment", SEGMENTS);
  const sort = parseChoice(params, "sort", SORTS);
  const featured = parseFeatured(params);
  const search = parseSearch(params);
  const page = parseInteger(params, "page", 1, 1, MAX_PAGE);
  const limit = parseInteger(params, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);

  const col = columns(lang);

  // Solo productos publicados y no eliminados.
  const where = ["p.status = 'published'", "p.deleted_at IS NULL"];
  const binds = [];

  if (species) {
    where.push(
      "EXISTS (SELECT 1 FROM product_species s WHERE s.product_id = p.id AND s.species = ?)"
    );
    binds.push(species);
  }
  if (category) {
    where.push("c.slug = ?");
    binds.push(category);
  }
  if (segment) {
    where.push("p.price_segment = ?");
    binds.push(segment);
  }
  if (featured) {
    where.push("p.is_featured = 1");
  }
  if (search) {
    const pattern = `%${escapeLike(search)}%`;
    where.push(
      `(COALESCE(${col.name}, '') LIKE ? ESCAPE '\\'
        OR COALESCE(${col.short}, '') LIKE ? ESCAPE '\\'
        OR COALESCE(${col.description}, '') LIKE ? ESCAPE '\\')`
    );
    binds.push(pattern, pattern, pattern);
  }

  const whereSql = `WHERE ${where.join(" AND ")}`;

  const tieBreak = `${col.name} COLLATE NOCASE ASC, p.id ASC`;
  const orderings = {
    // Orden predeterminado: destacados primero, después el resto.
    default: `p.is_featured DESC, ${tieBreak}`,
    name: tieBreak,
    // Productos sin precio siempre al final.
    price_asc: `(p.price_cents IS NULL) ASC, p.price_cents ASC, ${tieBreak}`,
    price_desc: `(p.price_cents IS NULL) ASC, p.price_cents DESC, ${tieBreak}`
  };
  const orderSql = `ORDER BY ${orderings[sort || "default"]}`;

  const countRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total ${PRODUCT_FROM} ${whereSql}`
  )
    .bind(...binds)
    .first();

  const total = countRow ? countRow.total : 0;
  const totalPages = Math.ceil(total / limit);
  const offset = (page - 1) * limit;

  const result = await env.DB.prepare(
    `${productSelect(lang, false)} ${PRODUCT_FROM} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`
  )
    .bind(...binds, limit, offset)
    .all();

  const products = (result.results || []).map((row) => formatProduct(row, false));

  return jsonSuccess({
    language: lang,
    products,
    pagination: { page, limit, total, total_pages: totalPages }
  });
}

async function getProduct(id, url, env) {
  const lang = parseLanguage(url.searchParams);

  const row = await env.DB.prepare(
    `${productSelect(lang, true)} ${PRODUCT_FROM}
     WHERE p.id = ? AND p.status = 'published' AND p.deleted_at IS NULL`
  )
    .bind(id)
    .first();

  if (!row) {
    throw new ApiError(404, "NOT_FOUND", "Product not found.");
  }

  return jsonSuccess({ language: lang, product: formatProduct(row, true) });
}

/* =====================================================================
   Utilidades de seguridad (criptografía, cookies, origen)
   ===================================================================== */

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 32 bytes aleatorios -> 43 caracteres base64url
function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256Bytes(text) {
  const data = new TextEncoder().encode(text);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

async function sha256Hex(text) {
  const bytes = await sha256Bytes(text);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Base64url(text) {
  return base64url(await sha256Bytes(text));
}

// Comparación en tiempo constante para cadenas.
function timingSafeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index++) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name && !(name in cookies)) cookies[name] = value;
  }
  return cookies;
}

function buildCookie(name, value, maxAgeSeconds) {
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

function clearCookie(name) {
  return buildCookie(name, "", 0);
}

// Comprueba que la petición viene de este mismo sitio.
// Sec-Fetch-Site lo pone el navegador y el JavaScript de una página no puede falsificarlo.
// Se mira primero porque con "Referrer-Policy: no-referrer" el navegador envía "Origin: null"
// incluso en formularios del mismo sitio.
function isSameOrigin(request, url) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  return request.headers.get("Origin") === url.origin;
}

function csrfTokenFor(sessionId) {
  return sha256Hex(`pawnest-csrf:${sessionId}`);
}

/* =====================================================================
   Configuración de acceso y lista de administradores
   ===================================================================== */

function getAuthConfig(env) {
  const missing = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "ADMIN_GITHUB_IDS"].filter(
    (name) => typeof env[name] !== "string" || env[name].trim() === ""
  );
  if (missing.length > 0) {
    console.error("Missing authentication configuration:", missing.join(", "));
    return null;
  }

  const adminIds = new Set();
  for (const piece of env.ADMIN_GITHUB_IDS.split(",")) {
    const trimmed = piece.trim();
    if (/^[0-9]{1,15}$/.test(trimmed)) adminIds.add(Number(trimmed));
  }
  if (adminIds.size === 0) {
    console.error("ADMIN_GITHUB_IDS does not contain any valid numeric ID.");
    return null;
  }

  return {
    clientId: env.GITHUB_CLIENT_ID.trim(),
    clientSecret: env.GITHUB_CLIENT_SECRET.trim(),
    adminIds
  };
}

/* =====================================================================
   Sesiones administrativas (tabla admin_sessions)
   Solo se guarda el HASH del identificador de sesión, nunca el valor real.
   El token de GitHub no se guarda: se usa una vez y se descarta.
   ===================================================================== */

async function createSession(env, githubUserId) {
  const sessionId = randomToken();
  const sessionHash = await sha256Hex(sessionId);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + SESSION_MAX_AGE_SECONDS * 1000).toISOString();

  // Limpieza de sesiones ya caducadas.
  await env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(nowIso).run();

  await env.DB.prepare(
    `INSERT INTO admin_sessions (session_hash, github_user_id, created_at, expires_at, last_activity)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(sessionHash, githubUserId, nowIso, expiresIso, nowIso)
    .run();

  return sessionId;
}

async function deleteSessionByHash(env, sessionHash) {
  await env.DB.prepare("DELETE FROM admin_sessions WHERE session_hash = ?").bind(sessionHash).run();
}

async function writeAudit(env, githubUserId, action, entityId) {
  await env.DB.prepare(
    `INSERT INTO admin_audit_log (id, admin_github_id, action, entity_type, entity_id, created_at, details)
     VALUES (?, ?, ?, 'session', ?, ?, '{}')`
  )
    .bind(crypto.randomUUID(), githubUserId, action, entityId, new Date().toISOString())
    .run();
}

// Devuelve { sessionId, sessionHash, githubUserId } o null.
async function getAdminSession(request, env, adminIds) {
  const sessionId = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE];
  if (!sessionId || !/^[A-Za-z0-9_-]{43}$/.test(sessionId)) return null;

  const sessionHash = await sha256Hex(sessionId);
  const row = await env.DB.prepare(
    `SELECT github_user_id, expires_at, last_activity
     FROM admin_sessions WHERE session_hash = ?`
  )
    .bind(sessionHash)
    .first();

  if (!row) return null;

  const now = Date.now();
  const expired = Date.parse(row.expires_at) <= now;
  const idle = Date.parse(row.last_activity) + SESSION_IDLE_SECONDS * 1000 <= now;
  // La autorización se comprueba en cada petición: si se quita a alguien de la lista,
  // su sesión deja de valer de inmediato.
  const stillAdmin = adminIds.has(row.github_user_id);

  if (expired || idle || !stillAdmin) {
    await deleteSessionByHash(env, sessionHash);
    return null;
  }

  if (now - Date.parse(row.last_activity) > SESSION_TOUCH_SECONDS * 1000) {
    await env.DB.prepare("UPDATE admin_sessions SET last_activity = ? WHERE session_hash = ?")
      .bind(new Date(now).toISOString(), sessionHash)
      .run();
  }

  return { sessionId, sessionHash, githubUserId: row.github_user_id };
}

/* =====================================================================
   Páginas simples y redirecciones para /auth
   ===================================================================== */

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function pageResponse(status, titleEn, titleEs, bodyHtml = "", cookies = []) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(titleEn)} | PawNest</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:#f4efe5;color:#333735;line-height:1.6}
main{max-width:520px;margin:12vh auto;padding:32px;background:#fff;border-top:4px solid #d38b68;border-radius:14px}
h1{color:#244638;font-size:1.4rem;margin:0 0 .5em}
a,button{font:inherit}
a{color:#244638}
button{min-height:44px;padding:0 24px;border:0;border-radius:999px;background:#244638;color:#f4efe5;font-weight:700;cursor:pointer}
button:focus-visible,a:focus-visible{outline:3px solid #244638;outline-offset:3px}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(titleEn)} / ${escapeHtml(titleEs)}</h1>
${bodyHtml}
<p><a href="/">PawNest</a></p>
</main>
</body>
</html>`;

  const headers = new Headers({
    ...BASE_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(html, { status, headers });
}

function redirectResponse(location, cookies = [], status = 302) {
  const headers = new Headers({ ...BASE_HEADERS, Location: location });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status, headers });
}

/* =====================================================================
   Flujo de acceso con GitHub App: login -> callback -> sesión -> logout
   ===================================================================== */

async function authLogin(env) {
  const config = getAuthConfig(env);
  if (!config) {
    return pageResponse(500, "Sign-in is not available", "El acceso no está disponible", "<p>Authentication is not configured. / La autenticación no está configurada.</p>");
  }

  const state = randomToken();
  const codeVerifier = randomToken();
  const codeChallenge = await sha256Base64url(codeVerifier);

  const authorizeUrl = new URL(GITHUB_AUTHORIZE_URL);
  authorizeUrl.searchParams.set("client_id", config.clientId);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  // No se envía redirect_uri: GitHub usa la Callback URL registrada en la app.

  const oauthCookie = buildCookie(OAUTH_COOKIE, `${state}.${codeVerifier}`, OAUTH_COOKIE_MAX_AGE_SECONDS);
  return redirectResponse(authorizeUrl.toString(), [oauthCookie]);
}

async function exchangeCodeForUser(config, code, codeVerifier) {
  const tokenResponse = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "PawNest-Admin" },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      code_verifier: codeVerifier
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!tokenResponse.ok) throw new Error(`GitHub token endpoint returned ${tokenResponse.status}`);

  const tokenData = await tokenResponse.json();
  if (!tokenData || typeof tokenData.access_token !== "string") {
    throw new Error("GitHub did not return an access token.");
  }

  const userResponse = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "PawNest-Admin",
      "X-GitHub-Api-Version": "2022-11-28"
    },
    signal: AbortSignal.timeout(10000)
  });
  if (!userResponse.ok) throw new Error(`GitHub user endpoint returned ${userResponse.status}`);

  const user = await userResponse.json();
  if (!user || !Number.isSafeInteger(user.id)) throw new Error("GitHub did not return a valid user ID.");

  // El token de GitHub se descarta aquí: no se guarda en ningún sitio.
  return user.id;
}

async function authCallback(request, url, env) {
  const clearOauth = [clearCookie(OAUTH_COOKIE)];

  const config = getAuthConfig(env);
  if (!config) {
    return pageResponse(500, "Sign-in is not available", "El acceso no está disponible", "<p>Authentication is not configured. / La autenticación no está configurada.</p>", clearOauth);
  }

  if (url.searchParams.has("error")) {
    return pageResponse(403, "Sign-in cancelled", "Inicio de sesión cancelado", "<p>The sign-in was not completed. / No se completó el inicio de sesión.</p>", clearOauth);
  }

  const code = url.searchParams.get("code");
  const stateParam = url.searchParams.get("state");
  const cookieValue = parseCookies(request.headers.get("Cookie"))[OAUTH_COOKIE] || "";
  const [cookieState, codeVerifier] = cookieValue.split(".");

  const invalid =
    !code ||
    code.length > 200 ||
    !stateParam ||
    !/^[A-Za-z0-9_-]{43}$/.test(cookieState || "") ||
    !/^[A-Za-z0-9_-]{43}$/.test(codeVerifier || "") ||
    !timingSafeEqualStrings(stateParam, cookieState);

  if (invalid) {
    return pageResponse(400, "Invalid sign-in request", "Solicitud de acceso no válida", "<p>The request is invalid or expired. Please try again. / La solicitud no es válida o caducó. Inténtalo de nuevo.</p><p><a href=\"/auth/login\">Sign in / Iniciar sesión</a></p>", clearOauth);
  }

  let githubUserId;
  try {
    githubUserId = await exchangeCodeForUser(config, code, codeVerifier);
  } catch (error) {
    console.error("GitHub sign-in failed:", error.message);
    return pageResponse(502, "Sign-in failed", "No se pudo iniciar sesión", "<p>GitHub could not complete the sign-in. Please try again. / GitHub no pudo completar el acceso. Inténtalo de nuevo.</p>", clearOauth);
  }

  // Autenticarse con GitHub NO da permisos: la cuenta debe estar en la lista de administradores.
  if (!config.adminIds.has(githubUserId)) {
    return pageResponse(403, "Access denied", "Acceso denegado", "<p>This GitHub account is not authorized. / Esta cuenta de GitHub no está autorizada.</p>", clearOauth);
  }

  // Sesión nueva en cada inicio de sesión (evita la fijación de sesión).
  const previousSessionId = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE];
  if (previousSessionId && /^[A-Za-z0-9_-]{43}$/.test(previousSessionId)) {
    await deleteSessionByHash(env, await sha256Hex(previousSessionId));
  }

  const sessionId = await createSession(env, githubUserId);
  await writeAudit(env, githubUserId, "login", (await sha256Hex(sessionId)).slice(0, 12));

  return redirectResponse(POST_LOGIN_REDIRECT, [
    buildCookie(SESSION_COOKIE, sessionId, SESSION_MAX_AGE_SECONDS),
    ...clearOauth
  ]);
}

async function authLogout(request, url, env) {
  if (request.method === "GET") {
    // Página con un botón: el cierre de sesión real es una petición POST del mismo sitio.
    return pageResponse(
      200,
      "Sign out",
      "Cerrar sesión",
      `<form method="post" action="/auth/logout"><button type="submit">Sign out / Cerrar sesión</button></form>`
    );
  }

  if (request.method !== "POST") {
    return pageResponse(405, "Method not allowed", "Método no permitido");
  }

  if (!isSameOrigin(request, url)) {
    return pageResponse(403, "Request blocked", "Solicitud bloqueada", "<p>Cross-site requests are not allowed. / No se permiten solicitudes desde otros sitios.</p>");
  }

  const sessionId = parseCookies(request.headers.get("Cookie"))[SESSION_COOKIE];
  if (sessionId && /^[A-Za-z0-9_-]{43}$/.test(sessionId)) {
    const sessionHash = await sha256Hex(sessionId);
    const row = await env.DB.prepare("SELECT github_user_id FROM admin_sessions WHERE session_hash = ?")
      .bind(sessionHash)
      .first();
    if (row) {
      await deleteSessionByHash(env, sessionHash);
      await writeAudit(env, row.github_user_id, "logout", sessionHash.slice(0, 12));
    }
  }

  return redirectResponse("/", [clearCookie(SESSION_COOKIE)], 303);
}

async function handleAuth(request, url, env, path) {
  if (path === "/auth/login") {
    if (request.method !== "GET") return pageResponse(405, "Method not allowed", "Método no permitido");
    return authLogin(env);
  }
  if (path === "/auth/callback") {
    if (request.method !== "GET") return pageResponse(405, "Method not allowed", "Método no permitido");
    return authCallback(request, url, env);
  }
  if (path === "/auth/logout") {
    return authLogout(request, url, env);
  }
  return pageResponse(404, "Not found", "No encontrado");
}

/* =====================================================================
   API administrativa: TODA ruta /api/admin/* exige sesión válida en el servidor
   ===================================================================== */

async function handleAdminApi(request, url, env, path) {
  const config = getAuthConfig(env);
  if (!config) {
    throw new ApiError(500, "CONFIG_ERROR", "Authentication is not configured.");
  }

  const session = await getAdminSession(request, env, config.adminIds);
  if (!session) {
    throw new ApiError(401, "UNAUTHENTICATED", "Sign in required.");
  }

  const csrfToken = await csrfTokenFor(session.sessionId);

  // Protección CSRF: toda operación que no sea de lectura exige mismo origen y token.
  if (request.method !== "GET") {
    if (!isSameOrigin(request, url)) {
      throw new ApiError(403, "FORBIDDEN", "Cross-site requests are not allowed.");
    }
    if (!timingSafeEqualStrings(request.headers.get("X-CSRF-Token") || "", csrfToken)) {
      throw new ApiError(403, "FORBIDDEN", "Missing or invalid CSRF token.");
    }
  }

  if (path === "/api/admin/me") {
    if (request.method !== "GET") {
      return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed.", { Allow: "GET" });
    }
    return jsonSuccess({ admin: { github_id: session.githubUserId }, csrf_token: csrfToken });
  }

  throw new ApiError(404, "NOT_FOUND", "API route not found.");
}

/* =====================================================================
   Enrutador principal
   ===================================================================== */

async function handleApi(request, url, env, path) {
  if (path === "/api/admin" || path.startsWith("/api/admin/")) {
    return handleAdminApi(request, url, env, path);
  }

  if (request.method !== "GET") {
    return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed.", { Allow: "GET" });
  }

  if (path === "/api/categories") {
    return getCategories(url, env);
  }

  if (path === "/api/products") {
    return getProducts(url, env);
  }

  const match = path.match(/^\/api\/products\/([^/]+)$/);
  if (match) {
    let id;
    try {
      id = decodeURIComponent(match[1]);
    } catch (error) {
      throw new ApiError(404, "NOT_FOUND", "Product not found.");
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new ApiError(404, "NOT_FOUND", "Product not found.");
    }
    return getProduct(id, url, env);
  }

  throw new ApiError(404, "NOT_FOUND", "API route not found.");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/api" || path.startsWith("/api/")) {
      try {
        return await handleApi(request, url, env, path);
      } catch (error) {
        if (error instanceof ApiError) {
          return jsonError(error.status, error.code, error.message);
        }
        console.error("API error:", error);
        return jsonError(500, "INTERNAL_ERROR", "Unexpected server error.");
      }
    }

    if (path === "/auth" || path.startsWith("/auth/")) {
      try {
        return await handleAuth(request, url, env, path);
      } catch (error) {
        console.error("Auth error:", error);
        return pageResponse(500, "Unexpected error", "Error inesperado", "<p>Please try again later. / Inténtalo de nuevo más tarde.</p>");
      }
    }

    return env.ASSETS.fetch(request);
  }
};
