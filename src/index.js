// PawNest - Worker principal
// API pública de solo lectura (fase 6). Todas las respuestas de /api usan:
//   éxito: { "success": true, ... }
//   error: { "success": false, "error": { "code": "...", "message": "..." } }
// Todas las respuestas de /api llevan "Cache-Control: no-store".

const LANGUAGES = ["en", "es"];
const SPECIES = ["dog", "cat"];
const SEGMENTS = ["budget", "mid_range", "premium"];
const SORTS = ["name", "price_asc", "price_desc"];

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 60;
const MAX_PAGE = 10000;
const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 100;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function jsonSuccess(data) {
  return Response.json(
    { success: true, ...data },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}

function jsonError(status, code, message, extraHeaders = {}) {
  return Response.json(
    { success: false, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store", ...extraHeaders } }
  );
}

/* ---------- Validación de parámetros ---------- */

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

/* ---------- Utilidades ---------- */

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

/* ---------- Rutas ---------- */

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

async function handleApi(request, url, env, path) {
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

    return env.ASSETS.fetch(request);
  }
};
