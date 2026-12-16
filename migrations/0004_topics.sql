-- Теми форуму: у якій темі написано повідомлення, як теми називаються і скільки в них пишуть по днях.

-- Тема повідомлення. «Загальна» тема форуму має номер 1. NULL — група без тем
-- або повідомлення, записане до того, як бот почав стежити за темами.
ALTER TABLE messages ADD COLUMN topic_id INTEGER;

-- Назви тем. Бот дізнається їх зі службових повідомлень про створення й зміну теми,
-- а також з першого повідомлення теми, на яке Telegram посилається в кожному повідомленні теми.
CREATE TABLE topics (
  chat_id    INTEGER NOT NULL,
  topic_id   INTEGER NOT NULL,
  name       TEXT    NOT NULL,
  icon_color INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, topic_id)
);

-- Скільки повідомлень написав кожен учасник у кожній темі за день (альбом = 1).
CREATE TABLE day_topics (
  chat_id   INTEGER NOT NULL,
  day       INTEGER NOT NULL,
  topic_id  INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  cnt       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, day, topic_id, author_id)
);

CREATE TRIGGER messages_topic_ins AFTER INSERT ON messages
WHEN NEW.topic_id IS NOT NULL AND (NEW.media_group_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.media_group_id = NEW.media_group_id
    AND m.message_id <> NEW.message_id
))
BEGIN
  INSERT INTO day_topics (chat_id, day, topic_id, author_id, cnt)
  VALUES (NEW.chat_id, (NEW.date + 7200) / 86400, NEW.topic_id, NEW.author_id, 1)
  ON CONFLICT (chat_id, day, topic_id, author_id) DO UPDATE SET cnt = cnt + 1;
END;

-- Імпорт історії дописує тему повідомленням, які бот записав раніше без неї.
CREATE TRIGGER messages_topic_set AFTER UPDATE OF topic_id ON messages
WHEN OLD.topic_id IS NULL AND NEW.topic_id IS NOT NULL AND (NEW.media_group_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.media_group_id = NEW.media_group_id
    AND m.message_id <> NEW.message_id
    AND m.topic_id IS NOT NULL
))
BEGIN
  INSERT INTO day_topics (chat_id, day, topic_id, author_id, cnt)
  VALUES (NEW.chat_id, (NEW.date + 7200) / 86400, NEW.topic_id, NEW.author_id, 1)
  ON CONFLICT (chat_id, day, topic_id, author_id) DO UPDATE SET cnt = cnt + 1;
END;
