// PawNest - Worker principal
//
// 1) API pública de solo lectura (/api/categories, /api/products, /api/products/:id)
// 2) Acceso administrativo con GitHub App (/auth/login, /auth/callback, /auth/logout)
// 3) API administrativa protegida por sesión: /api/admin/me, productos y categorías (fase 7.2)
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
  constructor(status, code, message, fields = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff"
};

function jsonSuccess(data, status = 200) {
  return Response.json({ success: true, ...data }, { status, headers: BASE_HEADERS });
}

function jsonError(status, code, message, extraHeaders = {}, fields = null) {
  const error = { code, message };
  if (fields) error.fields = fields;
  return Response.json(
    { success: false, error },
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
  await auditStatement(env, githubUserId, action, "session", entityId).run();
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
   API administrativa de productos y categorías (fase 7.2)
   Todas estas funciones se llaman SOLO desde handleAdminApi, después de
   comprobar sesión, autorización y CSRF.
   ===================================================================== */

const PRODUCT_STATUSES = ["draft", "published", "inactive"];
const PRODUCT_TEXT_LIMITS = {
  name_en: 120,
  name_es: 120,
  short_description_en: 200,
  short_description_es: 200,
  description_en: 5000,
  description_es: 5000,
  retailer_name: 120,
  image_alt_en: 200,
  image_alt_es: 200
};
const PRODUCT_FIELDS = new Set([
  ...Object.keys(PRODUCT_TEXT_LIMITS),
  "category_id",
  "species",
  "price_cents",
  "price_segment",
  "price_checked_at",
  "affiliate_url",
  "status",
  "is_featured"
]);
// Para publicar, estos campos son obligatorios (además de categoría y al menos una especie).
const PUBLISH_REQUIRED_TEXT = [
  "name_en",
  "name_es",
  "short_description_en",
  "short_description_es",
  "description_en",
  "description_es",
  "retailer_name",
  "affiliate_url"
];
const MAX_BODY_BYTES = 64 * 1024;
const MAX_PRICE_CENTS = 10000000; // 100.000,00 USD
const CATEGORY_NAME_LIMIT = 80;

function validationError(errors) {
  return new ApiError(400, "VALIDATION_ERROR", "Some fields are invalid.", errors);
}

async function readJsonBody(request) {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!type.startsWith("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json.");
  }
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new ApiError(400, "INVALID_JSON", "Request body is not valid JSON.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "INVALID_JSON", "Request body must be a JSON object.");
  }
  return body;
}

/* ---------- Limpieza y validación de campos ----------
   Cada función devuelve el valor limpio, o undefined si es inválido
   (y entonces ya añadió el error a la lista). */

function cleanText(value, max, field, errors) {
  if (value === null) return null;
  if (typeof value !== "string") {
    errors.push({ field, message: "Must be text or null." });
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > max) {
    errors.push({ field, message: `Must be at most ${max} characters.` });
    return undefined;
  }
  return trimmed;
}

function cleanAffiliateUrl(value, errors) {
  const text = cleanText(value, 2000, "affiliate_url", errors);
  if (text === null || text === undefined) return text;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (error) {
    errors.push({ field: "affiliate_url", message: "Must be a valid https:// address." });
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    errors.push({ field: "affiliate_url", message: "Must be a valid https:// address without credentials." });
    return undefined;
  }
  return text;
}

function cleanDate(value, errors) {
  if (value === null) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value) return value;
  }
  errors.push({ field: "price_checked_at", message: "Must be a valid date (YYYY-MM-DD) or null." });
  return undefined;
}

function cleanSpecies(value, errors) {
  if (
    !Array.isArray(value) ||
    value.length > SPECIES.length ||
    !value.every((item) => SPECIES.includes(item)) ||
    new Set(value).size !== value.length
  ) {
    errors.push({ field: "species", message: "Must be an array with 'dog' and/or 'cat'." });
    return undefined;
  }
  return [...value].sort();
}

function cleanProductField(field, raw, errors) {
  if (field in PRODUCT_TEXT_LIMITS) return cleanText(raw, PRODUCT_TEXT_LIMITS[field], field, errors);

  switch (field) {
    case "affiliate_url":
      return cleanAffiliateUrl(raw, errors);
    case "price_checked_at":
      return cleanDate(raw, errors);
    case "species":
      return cleanSpecies(raw, errors);
    case "category_id":
      if (raw === null) return null;
      if (typeof raw === "string" && /^[a-z0-9-]{1,64}$/.test(raw)) return raw;
      errors.push({ field, message: "Must be a category id or null." });
      return undefined;
    case "price_cents":
      if (raw === null) return null;
      if (Number.isInteger(raw) && raw >= 0 && raw <= MAX_PRICE_CENTS) return raw;
      errors.push({ field, message: `Must be a whole number of cents between 0 and ${MAX_PRICE_CENTS}, or null.` });
      return undefined;
    case "price_segment":
      if (raw === null || SEGMENTS.includes(raw)) return raw;
      errors.push({ field, message: `Must be one of: ${SEGMENTS.join(", ")}, or null.` });
      return undefined;
    case "status":
      if (PRODUCT_STATUSES.includes(raw)) return raw;
      errors.push({ field, message: `Must be one of: ${PRODUCT_STATUSES.join(", ")}.` });
      return undefined;
    case "is_featured":
      if (typeof raw === "boolean") return raw;
      errors.push({ field, message: "Must be true or false." });
      return undefined;
    default:
      return undefined;
  }
}

function emptyProduct() {
  const product = {
    category_id: null,
    species: [],
    price_cents: null,
    price_segment: null,
    price_checked_at: null,
    affiliate_url: null,
    status: "draft",
    is_featured: false
  };
  for (const field of Object.keys(PRODUCT_TEXT_LIMITS)) product[field] = null;
  return product;
}

// Combina lo recibido con el producto existente (si lo hay), valida y devuelve { next, changed }.
async function buildProduct(body, existing, env) {
  const errors = [];

  for (const key of Object.keys(body)) {
    if (!PRODUCT_FIELDS.has(key)) errors.push({ field: key, message: "Unknown field." });
  }

  const next = existing ? { ...existing } : emptyProduct();
  const changed = [];

  for (const [field, raw] of Object.entries(body)) {
    if (!PRODUCT_FIELDS.has(field)) continue;
    const value = cleanProductField(field, raw, errors);
    if (value === undefined) continue;
    if (JSON.stringify(value) !== JSON.stringify(next[field])) changed.push(field);
    next[field] = value;
  }

  if (errors.length > 0) throw validationError(errors);

  if (next.category_id !== null && (!existing || changed.includes("category_id"))) {
    const category = await env.DB.prepare("SELECT id FROM categories WHERE id = ?").bind(next.category_id).first();
    if (!category) errors.push({ field: "category_id", message: "Category does not exist." });
  }

  if (!existing && !next.name_en && !next.name_es) {
    errors.push({ field: "name_en", message: "Provide a name in English or Spanish." });
  }

  if (next.status === "published") {
    for (const field of PUBLISH_REQUIRED_TEXT) {
      if (!next[field]) errors.push({ field, message: "Required to publish." });
    }
    if (!next.category_id) errors.push({ field: "category_id", message: "Required to publish." });
    if (next.species.length === 0) errors.push({ field: "species", message: "Choose at least one species to publish." });
  }

  if (errors.length > 0) throw validationError(errors);
  return { next, changed };
}

/* ---------- Lectura de productos ---------- */

const ADMIN_PRODUCT_SELECT = `
  SELECT p.*,
         c.slug AS category_slug,
         c.name_en AS category_name_en,
         c.name_es AS category_name_es,
         (SELECT group_concat(ps.species) FROM product_species ps WHERE ps.product_id = p.id) AS species_list
  FROM products p
  LEFT JOIN categories c ON c.id = p.category_id
`;

function parseSpeciesList(value) {
  return value ? value.split(",").sort() : [];
}

function formatAdminProduct(row) {
  return {
    id: row.id,
    name_en: row.name_en,
    name_es: row.name_es,
    short_description_en: row.short_description_en,
    short_description_es: row.short_description_es,
    description_en: row.description_en,
    description_es: row.description_es,
    category_id: row.category_id,
    category: row.category_id
      ? { id: row.category_id, slug: row.category_slug, name_en: row.category_name_en, name_es: row.category_name_es }
      : null,
    species: parseSpeciesList(row.species_list),
    price_cents: row.price_cents,
    price_segment: row.price_segment,
    price_checked_at: row.price_checked_at,
    retailer_name: row.retailer_name,
    affiliate_url: row.affiliate_url,
    image_key: row.image_key,
    image_alt_en: row.image_alt_en,
    image_alt_es: row.image_alt_es,
    status: row.status,
    is_featured: row.is_featured === 1,
    deleted_at: row.deleted_at,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function loadAdminProduct(env, id) {
  const row = await env.DB.prepare(`${ADMIN_PRODUCT_SELECT} WHERE p.id = ?`).bind(id).first();
  return row ? formatAdminProduct(row) : null;
}

function auditStatement(env, githubUserId, action, entityType, entityId, details = {}) {
  return env.DB.prepare(
    `INSERT INTO admin_audit_log (id, admin_github_id, action, entity_type, entity_id, created_at, details)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    crypto.randomUUID(),
    githubUserId,
    action,
    entityType,
    entityId,
    new Date().toISOString(),
    JSON.stringify(details)
  );
}

async function listAdminProducts(url, env) {
  const params = url.searchParams;
  const status = parseChoice(params, "status", PRODUCT_STATUSES);
  const species = parseChoice(params, "species", SPECIES);
  const category = parseCategory(params);
  const search = parseSearch(params);
  const page = parseInteger(params, "page", 1, 1, MAX_PAGE);
  const limit = parseInteger(params, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
  const deletedParam = params.get("deleted");
  if (deletedParam !== null && deletedParam !== "" && deletedParam !== "1") {
    throw new ApiError(400, "INVALID_PARAMETER", "Parameter 'deleted' must be 1 when provided.");
  }
  const onlyDeleted = deletedParam === "1";

  const where = [onlyDeleted ? "p.deleted_at IS NOT NULL" : "p.deleted_at IS NULL"];
  const binds = [];
  if (status) {
    where.push("p.status = ?");
    binds.push(status);
  }
  if (species) {
    where.push("EXISTS (SELECT 1 FROM product_species s WHERE s.product_id = p.id AND s.species = ?)");
    binds.push(species);
  }
  if (category) {
    where.push("c.slug = ?");
    binds.push(category);
  }
  if (search) {
    const pattern = `%${escapeLike(search)}%`;
    where.push("(COALESCE(p.name_en, '') LIKE ? ESCAPE '\\' OR COALESCE(p.name_es, '') LIKE ? ESCAPE '\\')");
    binds.push(pattern, pattern);
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;

  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS total ${PRODUCT_FROM} ${whereSql}`)
    .bind(...binds)
    .first();
  const total = countRow ? countRow.total : 0;

  const result = await env.DB.prepare(
    `${ADMIN_PRODUCT_SELECT} ${whereSql} ORDER BY p.updated_at DESC, p.id ASC LIMIT ? OFFSET ?`
  )
    .bind(...binds, limit, (page - 1) * limit)
    .all();

  const products = (result.results || []).map((row) => {
    const product = formatAdminProduct(row);
    // La lista no incluye las descripciones largas.
    delete product.description_en;
    delete product.description_es;
    return product;
  });

  return jsonSuccess({
    products,
    pagination: { page, limit, total, total_pages: Math.ceil(total / limit) }
  });
}

async function getAdminProduct(id, env) {
  const product = await loadAdminProduct(env, id);
  if (!product) throw new ApiError(404, "NOT_FOUND", "Product not found.");
  return jsonSuccess({ product });
}

/* ---------- Escritura de productos ---------- */

function productColumnValues(next) {
  return [
    next.name_en,
    next.name_es,
    next.short_description_en,
    next.short_description_es,
    next.description_en,
    next.description_es,
    next.category_id,
    next.price_cents,
    next.price_segment,
    next.retailer_name,
    next.affiliate_url,
    next.image_alt_en,
    next.image_alt_es,
    next.status,
    next.is_featured ? 1 : 0,
    next.price_checked_at
  ];
}

function speciesStatements(env, productId, species) {
  return species.map((item) =>
    env.DB.prepare("INSERT INTO product_species (product_id, species) VALUES (?, ?)").bind(productId, item)
  );
}

async function createProduct(request, env, session) {
  const body = await readJsonBody(request);
  const { next } = await buildProduct(body, null, env);

  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  const statements = [
    env.DB.prepare(
      `INSERT INTO products (
         id, name_en, name_es, short_description_en, short_description_es,
         description_en, description_es, category_id, price_cents, price_segment,
         retailer_name, affiliate_url, image_alt_en, image_alt_es, status,
         is_featured, price_checked_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, ...productColumnValues(next), now, now),
    ...speciesStatements(env, id, next.species),
    auditStatement(env, session.githubUserId, "product.create", "product", id, { fields: Object.keys(body) })
  ];
  await env.DB.batch(statements);

  return jsonSuccess({ product: await loadAdminProduct(env, id) }, 201);
}

async function updateProduct(id, request, env, session) {
  const existing = await loadAdminProduct(env, id);
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Product not found.");
  if (existing.deleted_at) {
    throw new ApiError(409, "CONFLICT", "Product is deleted. Restore it before editing.");
  }

  const body = await readJsonBody(request);
  const { next, changed } = await buildProduct(body, existing, env);

  if (changed.length === 0) return jsonSuccess({ product: existing });

  const now = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      `UPDATE products SET
         name_en = ?, name_es = ?, short_description_en = ?, short_description_es = ?,
         description_en = ?, description_es = ?, category_id = ?, price_cents = ?, price_segment = ?,
         retailer_name = ?, affiliate_url = ?, image_alt_en = ?, image_alt_es = ?, status = ?,
         is_featured = ?, price_checked_at = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`
    ).bind(...productColumnValues(next), now, id)
  ];
  if (changed.includes("species")) {
    statements.push(env.DB.prepare("DELETE FROM product_species WHERE product_id = ?").bind(id));
    statements.push(...speciesStatements(env, id, next.species));
  }
  statements.push(auditStatement(env, session.githubUserId, "product.update", "product", id, { fields: changed }));
  await env.DB.batch(statements);

  return jsonSuccess({ product: await loadAdminProduct(env, id) });
}

async function deleteProduct(id, env, session) {
  const existing = await loadAdminProduct(env, id);
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Product not found.");
  if (existing.deleted_at) throw new ApiError(409, "CONFLICT", "Product is already deleted.");

  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE products SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL"
    ).bind(now, session.githubUserId, now, id),
    auditStatement(env, session.githubUserId, "product.delete", "product", id)
  ]);

  return jsonSuccess({ product: await loadAdminProduct(env, id) });
}

async function restoreProduct(id, env, session) {
  const existing = await loadAdminProduct(env, id);
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Product not found.");
  if (!existing.deleted_at) throw new ApiError(409, "CONFLICT", "Product is not deleted.");

  // Un producto restaurado vuelve siempre como borrador: nunca se publica solo.
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE products SET deleted_at = NULL, deleted_by = NULL, status = 'draft', updated_at = ? WHERE id = ?"
    ).bind(new Date().toISOString(), id),
    auditStatement(env, session.githubUserId, "product.restore", "product", id)
  ]);

  return jsonSuccess({ product: await loadAdminProduct(env, id) });
}

/* ---------- Categorías ---------- */

function formatAdminCategory(row) {
  return {
    id: row.id,
    name_en: row.name_en,
    name_es: row.name_es,
    slug: row.slug,
    is_active: row.is_active === 1,
    display_order: row.display_order,
    product_count: row.product_count,
    deletable: row.total_count === 0
  };
}

const ADMIN_CATEGORY_SELECT = `
  SELECT c.*,
         (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.deleted_at IS NULL) AS product_count,
         (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS total_count
  FROM categories c
`;

async function loadAdminCategory(env, id) {
  const row = await env.DB.prepare(`${ADMIN_CATEGORY_SELECT} WHERE c.id = ?`).bind(id).first();
  return row ? formatAdminCategory(row) : null;
}

async function listAdminCategories(env) {
  const result = await env.DB.prepare(`${ADMIN_CATEGORY_SELECT} ORDER BY c.display_order ASC, c.id ASC`).all();
  return jsonSuccess({ categories: (result.results || []).map(formatAdminCategory) });
}

function cleanCategoryFields(body, allowed, errors) {
  const clean = {};
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) errors.push({ field: key, message: "Unknown field." });
  }
  for (const field of ["name_en", "name_es"]) {
    if (field in body) {
      const value = cleanText(body[field], CATEGORY_NAME_LIMIT, field, errors);
      if (value === null) errors.push({ field, message: "Cannot be empty." });
      else if (value !== undefined) clean[field] = value;
    }
  }
  if ("slug" in body) {
    const value = body.slug;
    if (typeof value === "string" && value.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)) clean.slug = value;
    else errors.push({ field: "slug", message: "Use lowercase letters, numbers and single hyphens (max 64)." });
  }
  if ("is_active" in body) {
    if (typeof body.is_active === "boolean") clean.is_active = body.is_active;
    else errors.push({ field: "is_active", message: "Must be true or false." });
  }
  if ("display_order" in body) {
    if (Number.isInteger(body.display_order) && body.display_order >= 0 && body.display_order <= 9999) {
      clean.display_order = body.display_order;
    } else {
      errors.push({ field: "display_order", message: "Must be a whole number between 0 and 9999." });
    }
  }
  return clean;
}

async function createCategory(request, env, session) {
  const body = await readJsonBody(request);
  const errors = [];
  const clean = cleanCategoryFields(body, ["name_en", "name_es", "slug", "is_active", "display_order"], errors);
  for (const field of ["name_en", "name_es", "slug"]) {
    if (!(field in body)) errors.push({ field, message: "Required." });
  }
  if (errors.length > 0) throw validationError(errors);

  // El id es igual al slug y no cambia nunca.
  const taken = await env.DB.prepare("SELECT id FROM categories WHERE id = ? OR slug = ?")
    .bind(clean.slug, clean.slug)
    .first();
  if (taken) throw new ApiError(409, "CONFLICT", "A category with this slug already exists.");

  let displayOrder = clean.display_order;
  if (displayOrder === undefined) {
    const row = await env.DB.prepare("SELECT COALESCE(MAX(display_order), 0) + 1 AS next FROM categories").first();
    displayOrder = row.next;
  }

  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO categories (id, name_en, name_es, slug, is_active, display_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(clean.slug, clean.name_en, clean.name_es, clean.slug, clean.is_active === false ? 0 : 1, displayOrder, now, now),
    auditStatement(env, session.githubUserId, "category.create", "category", clean.slug)
  ]);

  return jsonSuccess({ category: await loadAdminCategory(env, clean.slug) }, 201);
}

async function updateCategory(id, request, env, session) {
  const existing = await loadAdminCategory(env, id);
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Category not found.");

  const body = await readJsonBody(request);
  const errors = [];
  const clean = cleanCategoryFields(body, ["name_en", "name_es", "slug", "is_active", "display_order"], errors);
  if (clean.slug !== undefined && clean.slug !== existing.slug) {
    errors.push({ field: "slug", message: "The slug cannot be changed." });
  }
  if (errors.length > 0) throw validationError(errors);
  delete clean.slug;

  const changed = Object.keys(clean).filter((field) => clean[field] !== existing[field]);
  if (changed.length === 0) return jsonSuccess({ category: existing });

  const next = { ...existing, ...clean };
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE categories SET name_en = ?, name_es = ?, is_active = ?, display_order = ?, updated_at = ? WHERE id = ?"
    ).bind(next.name_en, next.name_es, next.is_active ? 1 : 0, next.display_order, new Date().toISOString(), id),
    auditStatement(env, session.githubUserId, "category.update", "category", id, { fields: changed })
  ]);

  return jsonSuccess({ category: await loadAdminCategory(env, id) });
}

async function deleteCategory(id, env, session) {
  const row = await env.DB.prepare(`${ADMIN_CATEGORY_SELECT} WHERE c.id = ?`).bind(id).first();
  if (!row) throw new ApiError(404, "NOT_FOUND", "Category not found.");

  // Si algún producto (incluso uno eliminado) usa la categoría, no se borra nada.
  if (row.total_count > 0) {
    throw new ApiError(
      409,
      "CONFLICT",
      `Category is used by ${row.total_count} product(s). Move or remove them first.`
    );
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM categories WHERE id = ?").bind(id),
    auditStatement(env, session.githubUserId, "category.delete", "category", id)
  ]);

  return jsonSuccess({ deleted: true, id });
}

/* ---------- Enrutador administrativo ---------- */

function byMethod(request, handlers) {
  const handler = handlers[request.method];
  if (!handler) {
    return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed.", { Allow: Object.keys(handlers).join(", ") });
  }
  return handler();
}

function routeAdmin(request, url, env, path, session, csrfToken) {
  if (path === "/api/admin/me") {
    return byMethod(request, { GET: () => jsonSuccess({ admin: { github_id: session.githubUserId }, csrf_token: csrfToken }) });
  }

  if (path === "/api/admin/products") {
    return byMethod(request, {
      GET: () => listAdminProducts(url, env),
      POST: () => createProduct(request, env, session)
    });
  }

  let match = path.match(/^\/api\/admin\/products\/([A-Za-z0-9_-]{1,64})$/);
  if (match) {
    const id = match[1];
    return byMethod(request, {
      GET: () => getAdminProduct(id, env),
      PUT: () => updateProduct(id, request, env, session),
      DELETE: () => deleteProduct(id, env, session)
    });
  }

  match = path.match(/^\/api\/admin\/products\/([A-Za-z0-9_-]{1,64})\/restore$/);
  if (match) {
    return byMethod(request, { POST: () => restoreProduct(match[1], env, session) });
  }

  if (path === "/api/admin/categories") {
    return byMethod(request, {
      GET: () => listAdminCategories(env),
      POST: () => createCategory(request, env, session)
    });
  }

  match = path.match(/^\/api\/admin\/categories\/([a-z0-9-]{1,64})$/);
  if (match) {
    const id = match[1];
    return byMethod(request, {
      PUT: () => updateCategory(id, request, env, session),
      DELETE: () => deleteCategory(id, env, session)
    });
  }

  throw new ApiError(404, "NOT_FOUND", "API route not found.");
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

  return routeAdmin(request, url, env, path, session, csrfToken);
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
          return jsonError(error.status, error.code, error.message, {}, error.fields);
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

(async () => {
  // Prueba automática de la API administrativa de PawNest (fase 7.2).
  // Crea una categoría y un producto marcados como EJEMPLO, los modifica, los comprueba
  // en la tienda pública y al final los limpia. Pégalo en la consola del navegador (F12)
  // estando en https://pawnest.pawnest.workers.dev y con la sesión iniciada.
  const out = [];
  const t = (name, ok, detail = '') =>
    out.push({ prueba: name, resultado: ok ? 'OK' : 'FALLA', detalle: ok ? '' : String(detail).slice(0, 220) });

  const me = await fetch('/api/admin/me').then((r) => r.json()).catch(() => null);
  if (!me || !me.success) {
    console.error('Primero inicia sesión en /auth/login y luego vuelve a pegar este código.');
    return;
  }
  const csrf = me.csrf_token;
  const call = async (path, method = 'GET', body, withToken = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (withToken) headers['X-CSRF-Token'] = csrf;
    const r = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let j = null;
    try { j = await r.json(); } catch (e) {}
    return { s: r.status, j };
  };

  const slug = 'ejemplo-prueba-' + Date.now().toString(36);
  const today = new Date().toISOString().slice(0, 10);
  let productId = null;
  let categoryCreated = false;

  try {
    // 1. Categorías
    let r = await call('/api/admin/categories');
    t('Listar categorías (6 existentes)', r.s === 200 && r.j.categories.length >= 6, r.s);

    r = await call('/api/admin/categories', 'POST', {
      name_en: 'EXAMPLE test category', name_es: 'EJEMPLO categoría de prueba',
      slug, is_active: false, display_order: 999
    });
    categoryCreated = r.s === 201;
    t('Crear categoría de prueba (inactiva, oculta al público)', r.s === 201, JSON.stringify(r.j));
    if (!categoryCreated) throw new Error('No se pudo crear la categoría');

    r = await call('/api/admin/categories', 'POST', { name_en: 'x', name_es: 'x', slug });
    t('Slug repetido es rechazado (409)', r.s === 409, r.s);

    r = await fetch('/api/categories').then((x) => x.json());
    t('La categoría inactiva NO aparece en la tienda pública', !r.categories.some((c) => c.slug === slug), '');

    // 2. Productos: borrador
    r = await call('/api/admin/products', 'POST', { name_en: 'EXAMPLE product', category_id: slug });
    t('Crear borrador incompleto', r.s === 201 && r.j.product.status === 'draft', JSON.stringify(r.j));
    if (r.s !== 201) throw new Error('No se pudo crear el producto');
    productId = r.j.product.id;

    r = await fetch('/api/products/' + productId);
    t('El borrador NO es visible en la tienda pública (404)', r.status === 404, r.status);

    r = await call('/api/admin/products/' + productId, 'PUT', { status: 'published' });
    t('Publicar incompleto es rechazado (400) y dice qué falta', r.s === 400 && r.j.error.fields.length > 0, JSON.stringify(r.j));

    r = await call('/api/admin/products/' + productId, 'PUT', { affiliate_url: 'http://inseguro.example' });
    t('Enlace sin https es rechazado (400)', r.s === 400, r.s);
    r = await call('/api/admin/products/' + productId, 'PUT', { affiliate_url: 'javascript:alert(1)' });
    t('Enlace javascript: es rechazado (400)', r.s === 400, r.s);

    // 3. Publicar completo
    r = await call('/api/admin/products/' + productId, 'PUT', {
      name_en: 'EXAMPLE product', name_es: 'EJEMPLO producto',
      short_description_en: 'Example short text', short_description_es: 'Texto breve de ejemplo',
      description_en: 'Example full description', description_es: 'Descripción completa de ejemplo',
      species: ['dog', 'cat'], price_cents: 1999, price_segment: 'budget', price_checked_at: today,
      retailer_name: 'EJEMPLO tienda', affiliate_url: 'https://example.com/ejemplo',
      is_featured: true, status: 'published'
    });
    t('Completar y publicar el producto', r.s === 200 && r.j.product.status === 'published', JSON.stringify(r.j));

    // 4. Tienda pública
    r = await fetch('/api/products/' + productId + '?lang=es').then((x) => x.json());
    t('TIENDA: la ficha aparece en español al instante', r.success && r.product.name === 'EJEMPLO producto' && r.product.price_cents === 1999, JSON.stringify(r));
    r = await fetch('/api/products?species=cat&limit=60').then((x) => x.json());
    t('TIENDA: aparece en el filtro de gatos', r.products.some((p) => p.id === productId), '');
    r = await fetch('/api/products?species=dog&limit=60').then((x) => x.json());
    t('TIENDA: aparece en el filtro de perros', r.products.some((p) => p.id === productId), '');
    r = await fetch('/api/products?featured=1').then((x) => x.json());
    t('TIENDA: aparece entre los destacados', r.products.some((p) => p.id === productId), '');
    r = await fetch('/api/products?q=EJEMPLO&lang=es').then((x) => x.json());
    t('TIENDA: la búsqueda lo encuentra', r.products.some((p) => p.id === productId), '');

    // 5. Prueba fundamental: editar y ver el cambio sin publicar código
    r = await call('/api/admin/products/' + productId, 'PUT', { price_cents: 2599 });
    t('Cambiar el precio', r.s === 200 && r.j.product.price_cents === 2599, JSON.stringify(r.j));
    r = await fetch('/api/products/' + productId).then((x) => x.json());
    t('TIENDA: el nuevo precio se ve al instante (sin redeploy)', r.product && r.product.price_cents === 2599, JSON.stringify(r));

    // 6. Categoría con productos no se borra
    r = await call('/api/admin/categories/' + slug, 'DELETE');
    t('No se puede borrar una categoría con productos (409)', r.s === 409, r.s);

    // 7. Eliminar y restaurar
    r = await call('/api/admin/products/' + productId, 'DELETE');
    t('Eliminar el producto (eliminación lógica)', r.s === 200 && !!r.j.product.deleted_at, JSON.stringify(r.j));
    r = await fetch('/api/products/' + productId);
    t('TIENDA: el eliminado ya no se ve (404)', r.status === 404, r.status);
    r = await call('/api/admin/products?deleted=1');
    t('PANEL: aparece en la lista de eliminados', r.s === 200 && r.j.products.some((p) => p.id === productId), r.s);
    r = await call('/api/admin/products/' + productId + '/restore', 'POST');
    t('Restaurar: vuelve como BORRADOR, no publicado', r.s === 200 && r.j.product.status === 'draft', JSON.stringify(r.j));
    r = await fetch('/api/products/' + productId);
    t('TIENDA: el restaurado sigue oculto hasta publicarlo (404)', r.status === 404, r.status);

    // 8. Seguridad
    r = await call('/api/admin/products', 'POST', { name_en: 'sin token' }, false);
    t('SEGURIDAD: una escritura sin token CSRF es rechazada (403)', r.s === 403, r.s);
    r = await fetch('/api/admin/products', { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: '{"name_en":"sin sesion"}' });
    t('SEGURIDAD: una escritura sin sesión es rechazada (401)', r.status === 401, r.status);
  } catch (e) {
    t('La prueba se interrumpió', false, e.message);
  } finally {
    // Limpieza: deja el producto como borrador sin categoría, borra la categoría y elimina el producto.
    try {
      if (productId) await call('/api/admin/products/' + productId, 'PUT', { status: 'draft', category_id: null });
      if (categoryCreated) {
        const d = await call('/api/admin/categories/' + slug, 'DELETE');
        t('Limpieza: categoría de prueba borrada', d.s === 200, d.s);
      }
      if (productId) await call('/api/admin/products/' + productId, 'DELETE');
    } catch (e) {
      t('Limpieza', false, e.message);
    }
    const pub = await fetch('/api/categories').then((x) => x.json()).catch(() => null);
    t('Final: la tienda sigue mostrando 6 categorías', !!pub && pub.categories.length === 6, JSON.stringify(pub));
    console.table(out);
    const bad = out.filter((x) => x.resultado === 'FALLA').length;
    console.log(bad === 0 ? 'TODO OK (' + out.length + ' pruebas)' : bad + ' DE ' + out.length + ' PRUEBAS FALLARON: envíame la tabla.');
  }
})();
