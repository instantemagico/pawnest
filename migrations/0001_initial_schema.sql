
-- PAWNEST
-- Migration 0001: Initial database schema
-- Source: Documento 3 - Base de Datos Definitiva V1.2

PRAGMA foreign_keys = ON;

-- 1. CATEGORIES
CREATE TABLE categories (
    id TEXT PRIMARY KEY NOT NULL,
    name_en TEXT NOT NULL,
    name_es TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    is_active INTEGER NOT NULL
        CHECK (is_active IN (0, 1)),
    display_order INTEGER NOT NULL
        CHECK (typeof(display_order) = 'integer'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 2. PRODUCTS
CREATE TABLE products (
    id TEXT PRIMARY KEY NOT NULL,
    name_en TEXT,
    name_es TEXT,
    short_description_en TEXT,
    short_description_es TEXT,
    description_en TEXT,
    description_es TEXT,
    category_id TEXT,
    price_cents INTEGER
        CHECK (
            price_cents IS NULL OR
            (typeof(price_cents) = 'integer' AND price_cents >= 0)
        ),
    price_segment TEXT
        CHECK (
            price_segment IS NULL OR
            price_segment IN ('budget', 'mid_range', 'premium')
        ),
    retailer_name TEXT,
    affiliate_url TEXT,
    image_key TEXT,
    image_alt_en TEXT,
    image_alt_es TEXT,
    status TEXT NOT NULL
        CHECK (status IN ('draft', 'published', 'inactive')),
    is_featured INTEGER NOT NULL
        CHECK (is_featured IN (0, 1)),
    price_checked_at TEXT,
    deleted_at TEXT,
    deleted_by INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,

    FOREIGN KEY (category_id)
        REFERENCES categories(id)
        ON DELETE RESTRICT,

    CHECK (
        (deleted_at IS NULL AND deleted_by IS NULL)
        OR
        (deleted_at IS NOT NULL AND deleted_by IS NOT NULL)
    )
);

-- 3. PRODUCT SPECIES
CREATE TABLE product_species (
    product_id TEXT NOT NULL,
    species TEXT NOT NULL
        CHECK (species IN ('dog', 'cat')),

    PRIMARY KEY (product_id, species),

    FOREIGN KEY (product_id)
        REFERENCES products(id)
        ON DELETE CASCADE
);

-- 4. ADMIN SESSIONS
CREATE TABLE admin_sessions (
    session_hash TEXT PRIMARY KEY NOT NULL,
    github_user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_activity TEXT NOT NULL
);

-- 5. ADMIN AUDIT LOG
CREATE TABLE admin_audit_log (
    id TEXT PRIMARY KEY NOT NULL,
    admin_github_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    details TEXT NOT NULL
        CHECK (json_valid(details))
);

-- INDEXES
CREATE INDEX idx_products_category
    ON products(category_id);

CREATE INDEX idx_products_catalog
    ON products(status, deleted_at, is_featured);

CREATE INDEX idx_product_species_species
    ON product_species(species);

CREATE INDEX idx_admin_sessions_expiration
    ON admin_sessions(expires_at);

CREATE INDEX idx_admin_audit_log_created
    ON admin_audit_log(created_at);
