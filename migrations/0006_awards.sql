-- Нагороди (вкладка «Нагороди» в Mini App).
--
-- leaves      — хто сам вийшов з групи і коли (службове повідомлення left_chat_member або експорт історії).
-- fire_pairs  — хто кому хоч раз поставив 🔥: потрібне для «Вогники від усіх», щоб не перебирати всі реакції.
-- awards      — уже отримані нагороди. Нагорода лишається назавжди, навіть якщо умова потім перестала виконуватися.

CREATE TABLE leaves (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  date    INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id, date)
);

CREATE TABLE fire_pairs (
  chat_id    INTEGER NOT NULL,
  author_id  INTEGER NOT NULL,
  reactor_id INTEGER NOT NULL,
  first_date INTEGER NOT NULL,
  PRIMARY KEY (chat_id, author_id, reactor_id)
);

CREATE TABLE awards (
  chat_id INTEGER NOT NULL,
  award   TEXT    NOT NULL,
  user_id INTEGER NOT NULL,
  date    INTEGER NOT NULL,
  PRIMARY KEY (chat_id, award, user_id)
);

-- Вогники, які бот уже бачив до цієї міграції.
INSERT INTO fire_pairs (chat_id, author_id, reactor_id, first_date)
SELECT r.chat_id, m.author_id, r.reactor_id, MIN(r.date)
FROM reactions r
JOIN messages m ON m.chat_id = r.chat_id AND m.message_id = r.message_id
WHERE r.reaction = '🔥' AND m.author_id <> r.reactor_id
GROUP BY r.chat_id, m.author_id, r.reactor_id;

-- Новий 🔥 від когось іншого: запам'ятовуємо пару (пише в базу лише перший раз або якщо дата раніша).
CREATE TRIGGER fire_pairs_ins AFTER INSERT ON reactions
WHEN NEW.reaction = '🔥'
BEGIN
  INSERT INTO fire_pairs (chat_id, author_id, reactor_id, first_date)
  SELECT m.chat_id, m.author_id, NEW.reactor_id, NEW.date
  FROM messages m
  WHERE m.chat_id = NEW.chat_id
    AND m.message_id = NEW.message_id
    AND m.author_id <> NEW.reactor_id
  ON CONFLICT (chat_id, author_id, reactor_id) DO UPDATE SET first_date = excluded.first_date
  WHERE excluded.first_date < fire_pairs.first_date;
END;
