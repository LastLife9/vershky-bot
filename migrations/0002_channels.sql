-- Підтримка каналів: назви чатів, альбоми як один допис, анонімні реакції.

-- Назви чатів для перегляду статистики (npm run stats).
CREATE TABLE chats (
  id         INTEGER PRIMARY KEY,
  title      TEXT,
  type       TEXT    NOT NULL,
  first_seen INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Альбом (кілька фото/відео одним дописом) — це кілька повідомлень з одним media_group_id.
-- Рахуємо його як один допис.
ALTER TABLE messages ADD COLUMN media_group_id TEXT;

CREATE INDEX messages_media_group ON messages (chat_id, media_group_id)
  WHERE media_group_id IS NOT NULL;

DROP TRIGGER messages_count_ins;

CREATE TRIGGER messages_count_ins AFTER INSERT ON messages
WHEN NEW.media_group_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.media_group_id = NEW.media_group_id
    AND m.message_id <> NEW.message_id
)
BEGIN
  INSERT INTO message_counts (chat_id, author_id, cnt)
  VALUES (NEW.chat_id, NEW.author_id, 1)
  ON CONFLICT (chat_id, author_id) DO UPDATE SET cnt = cnt + 1;
END;

-- У каналах реакції анонімні: Telegram повідомляє лише, скільки разів поставлено
-- кожну реакцію на дописі. Зберігаємо останній відомий стан, а різниця йде в лічильники автора.
CREATE TABLE reaction_totals (
  chat_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  reaction   TEXT    NOT NULL,
  cnt        INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id, reaction)
);

CREATE TRIGGER reaction_totals_ins AFTER INSERT ON reaction_totals
BEGIN
  INSERT INTO reaction_counts (chat_id, author_id, reaction, cnt)
  SELECT m.chat_id, m.author_id, NEW.reaction, NEW.cnt
  FROM messages m
  WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id
  ON CONFLICT (chat_id, author_id, reaction) DO UPDATE SET cnt = cnt + excluded.cnt;
END;

CREATE TRIGGER reaction_totals_upd AFTER UPDATE OF cnt ON reaction_totals
BEGIN
  UPDATE reaction_counts
  SET cnt = cnt + NEW.cnt - OLD.cnt
  WHERE chat_id = NEW.chat_id
    AND reaction = NEW.reaction
    AND author_id = (
      SELECT m.author_id FROM messages m
      WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id
    );
END;

CREATE TRIGGER reaction_totals_del AFTER DELETE ON reaction_totals
BEGIN
  UPDATE reaction_counts
  SET cnt = cnt - OLD.cnt
  WHERE chat_id = OLD.chat_id
    AND reaction = OLD.reaction
    AND author_id = (
      SELECT m.author_id FROM messages m
      WHERE m.chat_id = OLD.chat_id AND m.message_id = OLD.message_id
    );
END;
