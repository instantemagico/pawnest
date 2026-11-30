
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/categories") {
      if (request.method !== "GET") {
        return Response.json(
          { error: "Method not allowed" },
          { status: 405 }
        );
      }

      try {
        const lang = url.searchParams.get("lang") === "es" ? "es" : "en";

        const result = await env.DB.prepare(`
          SELECT id, name_en, name_es, slug, display_order
          FROM categories
          WHERE is_active = 1
          ORDER BY display_order ASC
        `).all();

        const categories = (result.results || []).map((category) => ({
          id: category.id,
          name: lang === "es" ? category.name_es : category.name_en,
          slug: category.slug,
          display_order: category.display_order
        }));

        return Response.json(
          {
            success: true,
            language: lang,
            categories
          },
          {
            headers: {
              "Cache-Control": "public, max-age=60"
            }
          }
        );
      } catch (error) {
        console.error("Categories API error:", error);

        return Response.json(
          { error: "Unable to load categories" },
          { status: 500 }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};
