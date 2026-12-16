-- Mini App зі статистикою: підсумки по днях, імпорт історії, кеш і картинки для сторіс.

-- День рахується за київським часом без переходу на літній: (unix + 2 год) / доба.
-- Узимку межа доби точна, улітку повідомлення з 00:00 до 01:00 потрапляють у попередній день.

-- Скільки повідомлень написав кожен учасник за день (альбом = 1).
CREATE TABLE day_messages (
  chat_id   INTEGER NOT NULL,
  day       INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  cnt       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, day, author_id)
);

-- Скільки реакцій отримали повідомлення учасника, написані цього дня.
-- Реакція зараховується дню повідомлення, а не дню, коли її поставили.
CREATE TABLE day_reactions (
  chat_id   INTEGER NOT NULL,
  day       INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  reaction  TEXT    NOT NULL,
  cnt       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, day, author_id, reaction)
);

-- Повідомлення з експорту позначені номером імпорту, щоб реакції з експорту
-- додавались лише до щойно доданих повідомлень. NULL — бот записав сам.
ALTER TABLE messages ADD COLUMN import_batch INTEGER;

CREATE TRIGGER messages_day_ins AFTER INSERT ON messages
WHEN NEW.media_group_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.media_group_id = NEW.media_group_id
    AND m.message_id <> NEW.message_id
)
BEGIN
  INSERT INTO day_messages (chat_id, day, author_id, cnt)
  VALUES (NEW.chat_id, (NEW.date + 7200) / 86400, NEW.author_id, 1)
  ON CONFLICT (chat_id, day, author_id) DO UPDATE SET cnt = cnt + 1;
END;

CREATE TRIGGER reactions_day_ins AFTER INSERT ON reactions
BEGIN
  INSERT INTO day_reactions (chat_id, day, author_id, reaction, cnt)
  SELECT m.chat_id, (m.date + 7200) / 86400, m.author_id, NEW.reaction, 1
  FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.message_id = NEW.message_id
    AND m.author_id <> NEW.reactor_id
  ON CONFLICT (chat_id, day, author_id, reaction) DO UPDATE SET cnt = cnt + 1;
END;

CREATE TRIGGER reactions_day_del AFTER DELETE ON reactions
BEGIN
  UPDATE day_reactions
  SET cnt = cnt - 1
  WHERE chat_id = OLD.chat_id
    AND reaction = OLD.reaction
    AND EXISTS (
      SELECT 1 FROM messages m
      WHERE m.chat_id = OLD.chat_id
        AND m.message_id = OLD.message_id
        AND m.author_id <> OLD.reactor_id
        AND m.author_id = day_reactions.author_id
        AND (m.date + 7200) / 86400 = day_reactions.day
    );
END;

-- Підсумки реакцій: анонімні реакції каналів і реакції з імпортованої історії.
CREATE TRIGGER reaction_totals_day_ins AFTER INSERT ON reaction_totals
BEGIN
  INSERT INTO day_reactions (chat_id, day, author_id, reaction, cnt)
  SELECT m.chat_id, (m.date + 7200) / 86400, m.author_id, NEW.reaction, NEW.cnt
  FROM messages m
  WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id
  ON CONFLICT (chat_id, day, author_id, reaction) DO UPDATE SET cnt = cnt + excluded.cnt;
END;

CREATE TRIGGER reaction_totals_day_upd AFTER UPDATE OF cnt ON reaction_totals
BEGIN
  UPDATE day_reactions
  SET cnt = cnt + NEW.cnt - OLD.cnt
  WHERE chat_id = NEW.chat_id
    AND reaction = NEW.reaction
    AND EXISTS (
      SELECT 1 FROM messages m
      WHERE m.chat_id = NEW.chat_id
        AND m.message_id = NEW.message_id
        AND m.author_id = day_reactions.author_id
        AND (m.date + 7200) / 86400 = day_reactions.day
    );
END;

CREATE TRIGGER reaction_totals_day_del AFTER DELETE ON reaction_totals
BEGIN
  UPDATE day_reactions
  SET cnt = cnt - OLD.cnt
  WHERE chat_id = OLD.chat_id
    AND reaction = OLD.reaction
    AND EXISTS (
      SELECT 1 FROM messages m
      WHERE m.chat_id = OLD.chat_id
        AND m.message_id = OLD.message_id
        AND m.author_id = day_reactions.author_id
        AND (m.date + 7200) / 86400 = day_reactions.day
    );
END;

-- Підсумки для вже записаних даних.
INSERT INTO day_messages (chat_id, day, author_id, cnt)
SELECT m.chat_id, (m.date + 7200) / 86400, m.author_id, COUNT(*)
FROM messages m
WHERE m.media_group_id IS NULL
   OR m.message_id = (
     SELECT MIN(x.message_id) FROM messages x
     WHERE x.chat_id = m.chat_id AND x.media_group_id = m.media_group_id
   )
GROUP BY 1, 2, 3;

INSERT INTO day_reactions (chat_id, day, author_id, reaction, cnt)
SELECT chat_id, day, author_id, reaction, SUM(cnt)
FROM (
  SELECT r.chat_id, (m.date + 7200) / 86400 AS day, m.author_id, r.reaction, 1 AS cnt
  FROM reactions r
  JOIN messages m ON m.chat_id = r.chat_id AND m.message_id = r.message_id
  WHERE r.reactor_id <> m.author_id
  UNION ALL
  SELECT t.chat_id, (m.date + 7200) / 86400, m.author_id, t.reaction, t.cnt
  FROM reaction_totals t
  JOIN messages m ON m.chat_id = t.chat_id AND m.message_id = t.message_id
)
GROUP BY 1, 2, 3, 4;

-- Готова статистика для Mini App: перебудовується не частіше ніж раз на хвилину.
CREATE TABLE stats_cache (
  chat_id  INTEGER PRIMARY KEY,
  built_at INTEGER NOT NULL,
  json     TEXT    NOT NULL
);

-- Скільки рядків записав імпорт за добу (UTC): щоб не вичерпати безкоштовний ліміт D1.
CREATE TABLE import_usage (
  day  TEXT    PRIMARY KEY,
  rows INTEGER NOT NULL DEFAULT 0
);

-- Картинки «Ваш рік у Вершках» для поділитися в сторіс. Старші за 3 дні видаляються.
CREATE TABLE story_images (
  id      TEXT    PRIMARY KEY,
  data    TEXT    NOT NULL,
  created INTEGER NOT NULL
);
