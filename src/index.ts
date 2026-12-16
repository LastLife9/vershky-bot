import { handleUpdate, type Env } from "./bot";
import { handleApi } from "./miniapp";
import type { Update } from "./telegram";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("tg-stats-bot працює");
    }
    // Сторінку Mini App (public/app/) Cloudflare віддає сам, сюди доходять лише запити до API.
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/story/")) {
      try {
        return await handleApi(request, env, url);
      } catch (err) {
        console.error(`${request.method} ${url.pathname} failed`, err);
        return Response.json({ error: "internal" }, { status: 500 });
      }
    }
    if (url.pathname !== "/webhook") return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    // Telegram додає цей заголовок до кожного запиту, якщо вебхук налаштовано з secret_token.
    // Так ніхто сторонній не зможе підкинути фальшиві оновлення.
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }

    let update: Update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    try {
      const reply = await handleUpdate(update, env);
      // Тихий режим (за замовчуванням): бот нічого не пише в Telegram, лише збирає статистику.
      // Відповіді на команди вмикаються змінною SILENT = "false".
      if (!reply || env.SILENT !== "false") return new Response("ok");
      return Response.json(reply);
    } catch (err) {
      // Помилка 500 змусить Telegram повторити доставку. Запис у базу ідемпотентний,
      // тому повтор нічого не подвоїть, а тимчасовий збій бази не загубить дані.
      console.error(`update ${update.update_id} failed`, err);
      return new Response("Internal error", { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
