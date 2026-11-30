
-- PAWNEST
-- Migration 0002: Initial categories

INSERT INTO categories (
    id,
    name_en,
    name_es,
    slug,
    is_active,
    display_order,
    created_at,
    updated_at
)
VALUES
(
    'food-feeding',
    'Food & Feeding',
    'Alimentación',
    'food-feeding',
    1,
    1,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
),
(
    'beds-comfort',
    'Beds & Comfort',
    'Camas y comodidad',
    'beds-comfort',
    1,
    2,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
),
(
    'toys-entertainment',
    'Toys & Entertainment',
    'Juguetes y entretenimiento',
    'toys-entertainment',
    1,
    3,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
),
(
    'grooming-care',
    'Grooming & Care',
    'Higiene y cuidado',
    'grooming-care',
    1,
    4,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
),
(
    'walking-travel',
    'Walking & Travel',
    'Paseos y viajes',
    'walking-travel',
    1,
    5,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
),
(
    'training-accessories',
    'Training & Accessories',
    'Entrenamiento y accesorios',
    'training-accessories',
    1,
    6,
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
