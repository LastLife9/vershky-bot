-- Учасники: люди, а також чати, від імені яких пишуть
-- (анонімні адміни пишуть від імені групи, хтось може писати від імені каналу).
CREATE TABLE senders (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  username   TEXT,
  updated_at INTEGER NOT NULL
);

-- Хто автор кожного повідомлення. Текст не зберігаємо.
-- Потрібно, бо подія реакції не містить автора повідомлення.
CREATE TABLE messages (
  chat_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  author_id  INTEGER NOT NULL,
  date       INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

-- Поточний стан реакцій: хто яку реакцію тримає на якому повідомленні.
-- reaction: емодзі, 'custom:<id>' для кастомних емодзі або 'paid' для платних.
CREATE TABLE reactions (
  chat_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  reactor_id INTEGER NOT NULL,
  reaction   TEXT    NOT NULL,
  date       INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id, reactor_id, reaction)
);

-- Готові лічильники, щоб /stats читав кілька рядків, а не всю історію
-- (на безкоштовному D1 ліміт — 5 млн прочитаних рядків на день).
CREATE TABLE message_counts (
  chat_id   INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  cnt       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, author_id)
);

CREATE TABLE reaction_counts (
  chat_id   INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  reaction  TEXT    NOT NULL,
  cnt       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, author_id, reaction)
);

-- Лічильники оновлюються тригерами. INSERT OR IGNORE повторного запису
-- тригер не запускає, тож повторна доставка того самого оновлення нічого не подвоює.
CREATE TRIGGER messages_count_ins AFTER INSERT ON messages
BEGIN
  INSERT INTO message_counts (chat_id, author_id, cnt)
  VALUES (NEW.chat_id, NEW.author_id, 1)
  ON CONFLICT (chat_id, author_id) DO UPDATE SET cnt = cnt + 1;
END;

-- Реакції на власні повідомлення не рахуються.
-- Реакції на повідомлення, яких бот не бачив (до його появи), теж не рахуються.
CREATE TRIGGER reactions_count_ins AFTER INSERT ON reactions
BEGIN
  INSERT INTO reaction_counts (chat_id, author_id, reaction, cnt)
  SELECT m.chat_id, m.author_id, NEW.reaction, 1
  FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.message_id = NEW.message_id
    AND m.author_id <> NEW.reactor_id
  ON CONFLICT (chat_id, author_id, reaction) DO UPDATE SET cnt = cnt + 1;
END;

CREATE TRIGGER reactions_count_del AFTER DELETE ON reactions
BEGIN
  UPDATE reaction_counts
  SET cnt = cnt - 1
  WHERE chat_id = OLD.chat_id
    AND reaction = OLD.reaction
    AND author_id = (
      SELECT m.author_id
      FROM messages m
      WHERE m.chat_id = OLD.chat_id
        AND m.message_id = OLD.message_id
        AND m.author_id <> OLD.reactor_id
    );
END;
