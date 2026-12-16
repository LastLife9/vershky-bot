-- Швидші тригери денних підсумків реакцій.
-- Раніше зняття реакції перевіряло кожен рядок day_reactions групи (підзапит залежав від рядка),
-- тобто читало всю таблицю. Тепер день і автора повідомлення знаходимо один раз,
-- а потрібний рядок day_reactions — за первинним ключем. Результат той самий.

DROP TRIGGER IF EXISTS reactions_day_del;
CREATE TRIGGER reactions_day_del AFTER DELETE ON reactions
BEGIN
  UPDATE day_reactions
  SET cnt = cnt - 1
  WHERE chat_id = OLD.chat_id
    AND reaction = OLD.reaction
    AND day = (
      SELECT (m.date + 7200) / 86400 FROM messages m
      WHERE m.chat_id = OLD.chat_id AND m.message_id = OLD.message_id AND m.author_id <> OLD.reactor_id
    )
    AND author_id = (
      SELECT m.author_id FROM messages m
      WHERE m.chat_id = OLD.chat_id AND m.message_id = OLD.message_id AND m.author_id <> OLD.reactor_id
    );
END;

DROP TRIGGER IF EXISTS reaction_totals_day_upd;
CREATE TRIGGER reaction_totals_day_upd AFTER UPDATE OF cnt ON reaction_totals
BEGIN
  UPDATE day_reactions
  SET cnt = cnt + NEW.cnt - OLD.cnt
  WHERE chat_id = NEW.chat_id
    AND reaction = NEW.reaction
    AND day = (
      SELECT (m.date + 7200) / 86400 FROM messages m
      WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id
    )
    AND author_id = (
      SELECT m.author_id FROM messages m
      WHERE m.chat_id = NEW.chat_id AND m.message_id = NEW.message_id
    );
END;

DROP TRIGGER IF EXISTS reaction_totals_day_del;
CREATE TRIGGER reaction_totals_day_del AFTER DELETE ON reaction_totals
BEGIN
  UPDATE day_reactions
  SET cnt = cnt - OLD.cnt
  WHERE chat_id = OLD.chat_id
    AND reaction = OLD.reaction
    AND day = (
      SELECT (m.date + 7200) / 86400 FROM messages m
      WHERE m.chat_id = OLD.chat_id AND m.message_id = OLD.message_id
    )
    AND author_id = (
      SELECT m.author_id FROM messages m
      WHERE m.chat_id = OLD.chat_id AND m.message_id = OLD.message_id
    );
END;
