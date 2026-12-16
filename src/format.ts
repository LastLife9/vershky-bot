import type { Chat, ReactionType, User } from "./telegram";

const TIME_ZONE = "Europe/Kyiv";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Українська множина: 1 реакція, 2 реакції, 5 реакцій. */
export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export function messagesText(n: number): string {
  return `${n} ${plural(n, "повідомлення", "повідомлення", "повідомлень")}`;
}

export function reactionsText(n: number): string {
  return `${n} ${plural(n, "реакція", "реакції", "реакцій")}`;
}

export function userName(user: User): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ") || String(user.id);
}

export function chatName(chat: Chat): string {
  if (chat.title) return chat.title;
  return [chat.first_name, chat.last_name].filter(Boolean).join(" ") || String(chat.id);
}

/**
 * Стабільний id для автора, відомого лише за підписом у каналі (Telegram не дає його акаунт).
 * Від'ємне число менше за -2^52 не перетинається з id людей (додатні) і чатів (від'ємні, до ~-10^13).
 */
export function signatureAuthorId(signature: string): number {
  const text = signature.normalize("NFC").trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x5bd1e995);
  }
  const high = (h1 >>> 0) % 2 ** 18;
  const low = h2 >>> 0;
  return -(2 ** 52 + high * 2 ** 32 + low);
}

/** Ключ реакції для бази. */
export function reactionKey(reaction: ReactionType): string {
  switch (reaction.type) {
    case "emoji":
      return reaction.emoji;
    case "custom_emoji":
      return `custom:${reaction.custom_emoji_id}`;
    case "paid":
      return "paid";
    default:
      // Нові типи реакцій, яких ще немає в цьому коді.
      return String((reaction as { type: unknown }).type);
  }
}

/** Як показувати реакцію в статистиці. Кастомні емодзі бот не може намалювати, тому вони всі як 🧩. */
export function reactionLabel(key: string): string {
  if (key === "paid") return "⭐";
  if (key.startsWith("custom:")) return "🧩";
  return key;
}

export function formatDate(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  try {
    return new Intl.DateTimeFormat("uk-UA", {
      timeZone: TIME_ZONE,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
  } catch {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
  }
}
