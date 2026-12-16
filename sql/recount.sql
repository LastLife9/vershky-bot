-- Перераховує лічильники з нуля за сирими таблицями.
-- Знадобиться після імпорту старої історії або після зміни правил підрахунку.
-- Запуск: npx wrangler d1 execute tg-stats --remote --file sql/recount.sql

DELETE FROM message_counts;

-- Альбом рахується як один допис.
INSERT INTO message_counts (chat_id, author_id, cnt)
SELECT m.chat_id, m.author_id, COUNT(*)
FROM messages m
WHERE m.media_group_id IS NULL
   OR m.message_id = (
     SELECT MIN(x.message_id) FROM messages x
     WHERE x.chat_id = m.chat_id AND x.media_group_id = m.media_group_id
   )
GROUP BY m.chat_id, m.author_id;

DELETE FROM reaction_counts;

-- Групи: реакції конкретних людей (крім реакцій на власні повідомлення).
-- Канали: анонімні підсумки на кожному дописі.
INSERT INTO reaction_counts (chat_id, author_id, reaction, cnt)
SELECT chat_id, author_id, reaction, SUM(cnt)
FROM (
  SELECT r.chat_id, m.author_id, r.reaction, 1 AS cnt
  FROM reactions r
  JOIN messages m ON m.chat_id = r.chat_id AND m.message_id = r.message_id
  WHERE r.reactor_id <> m.author_id
  UNION ALL
  SELECT t.chat_id, m.author_id, t.reaction, t.cnt
  FROM reaction_totals t
  JOIN messages m ON m.chat_id = t.chat_id AND m.message_id = t.message_id
)
GROUP BY chat_id, author_id, reaction;

-- Підсумки по днях для Mini App (день — за київським часом без літнього переходу).
DELETE FROM day_messages;

INSERT INTO day_messages (chat_id, day, author_id, cnt)
SELECT m.chat_id, (m.date + 7200) / 86400, m.author_id, COUNT(*)
FROM messages m
WHERE m.media_group_id IS NULL
   OR m.message_id = (
     SELECT MIN(x.message_id) FROM messages x
     WHERE x.chat_id = m.chat_id AND x.media_group_id = m.media_group_id
   )
GROUP BY 1, 2, 3;

DELETE FROM day_reactions;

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

DELETE FROM day_topics;

INSERT INTO day_topics (chat_id, day, topic_id, author_id, cnt)
SELECT m.chat_id, (m.date + 7200) / 86400, m.topic_id, m.author_id, COUNT(*)
FROM messages m
WHERE m.topic_id IS NOT NULL
  AND (m.media_group_id IS NULL
   OR m.message_id = (
     SELECT MIN(x.message_id) FROM messages x
     WHERE x.chat_id = m.chat_id AND x.media_group_id = m.media_group_id AND x.topic_id IS NOT NULL
   ))
GROUP BY 1, 2, 3, 4;

DELETE FROM stats_cache;
