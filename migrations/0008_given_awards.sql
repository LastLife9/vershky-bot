-- Поставлені реакції, повернення в групу і нові нагороди.
--
-- day_given    — скільки реакцій кожен учасник поставив за день (день, коли поставив). Реакції на власні повідомлення не рахуються.
-- given_import — хто ставив реакції в імпортованій історії (експорт показує до трьох останніх на кожну реакцію).
-- joins        — хто зайшов у групу (сам чи його додали): для нагороди «Блудний вершок».
-- scan_state   — докуди переглянуто повідомлення по черзі (нагороди «Нічна зміна», «Монолог», «Голос у порожнечу»,
--                «Некромант» і рекорди року). Імпорт історії стирає стан, і перегляд починається спочатку.
-- Нагорода «Сам собі вершок» (реакція на власне повідомлення) записується в awards одразу тригерами.

CREATE TABLE day_given (
  chat_id    INTEGER NOT NULL,
  day        INTEGER NOT NULL,
  reactor_id INTEGER NOT NULL,
  reaction   TEXT    NOT NULL,
  cnt        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, day, reactor_id, reaction)
);

CREATE TABLE given_import (
  chat_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  reactor_id INTEGER NOT NULL,
  reaction   TEXT    NOT NULL,
  date       INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id, reactor_id, reaction)
);

CREATE TABLE joins (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  date    INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id, date)
);

CREATE TABLE scan_state (
  chat_id INTEGER PRIMARY KEY,
  cursor  INTEGER NOT NULL,
  json    TEXT    NOT NULL
);

-- Живі реакції: поставлена реакція рахується тому, хто її поставив (якщо це не його власне повідомлення
-- і її ще не порахував імпорт історії).
CREATE TRIGGER reactions_given_ins AFTER INSERT ON reactions
WHEN NOT EXISTS (
  SELECT 1 FROM messages m WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id AND m.author_id = NEW.reactor_id
) AND NOT EXISTS (
  SELECT 1 FROM given_import g
  WHERE g.chat_id = NEW.chat_id AND g.message_id = NEW.message_id AND g.reactor_id = NEW.reactor_id AND g.reaction = NEW.reaction
)
BEGIN
  INSERT INTO day_given (chat_id, day, reactor_id, reaction, cnt)
  VALUES (NEW.chat_id, (NEW.date + 7200) / 86400, NEW.reactor_id, NEW.reaction, 1)
  ON CONFLICT (chat_id, day, reactor_id, reaction) DO UPDATE SET cnt = cnt + 1;
END;

CREATE TRIGGER reactions_given_del AFTER DELETE ON reactions
WHEN NOT EXISTS (
  SELECT 1 FROM messages m WHERE m.chat_id = OLD.chat_id AND m.message_id = OLD.message_id AND m.author_id = OLD.reactor_id
) AND NOT EXISTS (
  SELECT 1 FROM given_import g
  WHERE g.chat_id = OLD.chat_id AND g.message_id = OLD.message_id AND g.reactor_id = OLD.reactor_id AND g.reaction = OLD.reaction
)
BEGIN
  UPDATE day_given SET cnt = cnt - 1
  WHERE chat_id = OLD.chat_id AND day = (OLD.date + 7200) / 86400 AND reactor_id = OLD.reactor_id AND reaction = OLD.reaction;
END;

CREATE TRIGGER given_import_ins AFTER INSERT ON given_import
WHEN NOT EXISTS (
  SELECT 1 FROM messages m WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id AND m.author_id = NEW.reactor_id
) AND NOT EXISTS (
  SELECT 1 FROM reactions r
  WHERE r.chat_id = NEW.chat_id AND r.message_id = NEW.message_id AND r.reactor_id = NEW.reactor_id AND r.reaction = NEW.reaction
)
BEGIN
  INSERT INTO day_given (chat_id, day, reactor_id, reaction, cnt)
  VALUES (NEW.chat_id, (NEW.date + 7200) / 86400, NEW.reactor_id, NEW.reaction, 1)
  ON CONFLICT (chat_id, day, reactor_id, reaction) DO UPDATE SET cnt = cnt + 1;
END;

-- «Сам собі вершок»: реакція на власне повідомлення (лишається з найпершою датою).
CREATE TRIGGER reactions_self_award AFTER INSERT ON reactions
BEGIN
  INSERT INTO awards (chat_id, award, user_id, date)
  SELECT NEW.chat_id, 'self', NEW.reactor_id, NEW.date FROM messages m
  WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id AND m.author_id = NEW.reactor_id AND NEW.reactor_id > 0
  ON CONFLICT (chat_id, award, user_id) DO UPDATE SET date = excluded.date WHERE excluded.date < awards.date;
END;

CREATE TRIGGER given_import_self_award AFTER INSERT ON given_import
BEGIN
  INSERT INTO awards (chat_id, award, user_id, date)
  SELECT NEW.chat_id, 'self', NEW.reactor_id, NEW.date FROM messages m
  WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id AND m.author_id = NEW.reactor_id AND NEW.reactor_id > 0
  ON CONFLICT (chat_id, award, user_id) DO UPDATE SET date = excluded.date WHERE excluded.date < awards.date;
END;

-- Те, що бот уже бачив наживо.
INSERT INTO day_given (chat_id, day, reactor_id, reaction, cnt)
SELECT r.chat_id, (r.date + 7200) / 86400, r.reactor_id, r.reaction, COUNT(*)
FROM reactions r
WHERE NOT EXISTS (
  SELECT 1 FROM messages m WHERE m.chat_id = r.chat_id AND m.message_id = r.message_id AND m.author_id = r.reactor_id
)
GROUP BY 1, 2, 3, 4;

INSERT INTO awards (chat_id, award, user_id, date)
SELECT r.chat_id, 'self', r.reactor_id, MIN(r.date)
FROM reactions r JOIN messages m ON m.chat_id = r.chat_id AND m.message_id = r.message_id
WHERE m.author_id = r.reactor_id AND r.reactor_id > 0
GROUP BY r.chat_id, r.reactor_id
ON CONFLICT (chat_id, award, user_id) DO UPDATE SET date = excluded.date WHERE excluded.date < awards.date;

-- Статистику треба перебудувати з новими полями.
DELETE FROM stats_cache;
