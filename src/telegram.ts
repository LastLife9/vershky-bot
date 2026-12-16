// Мінімальні типи Telegram Bot API, потрібні цьому боту.
// Повний опис: https://core.telegram.org/bots/api

export interface User {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface Chat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  /** Супергрупа з темами (форум). */
  is_forum?: boolean;
}

export interface ForumTopicCreated {
  name: string;
  icon_color?: number;
  icon_custom_emoji_id?: string;
}

export interface ForumTopicEdited {
  name?: string;
  icon_custom_emoji_id?: string;
}

export interface MessageEntity {
  type: string;
  offset: number;
  length: number;
}

export interface Message {
  message_id: number;
  date: number;
  chat: Chat;
  from?: User;
  sender_chat?: Chat;
  message_thread_id?: number;
  is_topic_message?: boolean;
  is_automatic_forward?: boolean;
  /** Підпис автора допису в каналі (якщо в каналі увімкнено «Підписувати повідомлення»). */
  author_signature?: string;
  /** Спільний для всіх повідомлень одного альбому. */
  media_group_id?: string;
  text?: string;
  entities?: MessageEntity[];
  migrate_to_chat_id?: number;
  /** У темі форуму, якщо повідомлення не відповідь, тут перше (службове) повідомлення теми з її назвою. */
  reply_to_message?: Message;
  forum_topic_created?: ForumTopicCreated;
  forum_topic_edited?: ForumTopicEdited;
  // Решта полів (фото, стікери, службові поля тощо) боту не потрібні.
  [field: string]: unknown;
}

export type ReactionType =
  | { type: "emoji"; emoji: string }
  | { type: "custom_emoji"; custom_emoji_id: string }
  | { type: "paid" };

export interface MessageReactionUpdated {
  chat: Chat;
  message_id: number;
  user?: User;
  actor_chat?: Chat;
  date: number;
  old_reaction: ReactionType[];
  new_reaction: ReactionType[];
}

export interface ReactionCount {
  type: ReactionType;
  total_count: number;
}

/** Анонімні реакції (у каналах): лише скільки разів поставлено кожну реакцію. */
export interface MessageReactionCountUpdated {
  chat: Chat;
  message_id: number;
  date: number;
  reactions: ReactionCount[];
}

export interface Update {
  update_id: number;
  message?: Message;
  channel_post?: Message;
  message_reaction?: MessageReactionUpdated;
  message_reaction_count?: MessageReactionCountUpdated;
}

/** Відповідь на вебхук: Telegram сам виконає цей метод API, токен боту не потрібен. */
export interface WebhookReply {
  method: "sendMessage";
  chat_id: number;
  text: string;
  parse_mode: "HTML";
  message_thread_id?: number;
  reply_parameters?: { message_id: number; allow_sending_without_reply: boolean };
  link_preview_options?: { is_disabled: boolean };
}
