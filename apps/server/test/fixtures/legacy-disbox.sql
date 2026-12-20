-- Base de Disbox d'origine (schéma de upstream/server/disbox-file.js)
-- Généré par scripts/generate-migration-fixtures.mjs : ne pas modifier à la main.
-- Webhooks factices : 111111111111111111, 222222222222222222, 333333333333333333 (jetons « faux_jeton_disque_* »).

CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    user_id TEXT,
    parent_id INTEGER,
    name TEXT,
    type TEXT,
    size INTEGER,
    content TEXT,
    created_at TEXT,
    updated_at TEXT
);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (1, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'Documents', 'directory', NULL, NULL, '2025-03-01T08:01:01.000Z', '2025-03-01T08:01:01.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (2, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'Photos été 2024 🌞', 'directory', NULL, NULL, '2025-03-01T08:02:02.000Z', '2025-03-01T08:02:02.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (3, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'rapport.pdf', 'file', 3145728, '["1300000000000007919"]', '2025-03-01T08:03:03.000Z', '2025-03-01T08:04:04.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (4, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'plage.jpg', 'file', 9437184, '["1300000000000015838","1300000000000023757"]', '2025-03-01T08:05:05.000Z', '2025-03-01T08:06:06.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (5, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'Crème brûlée.png', 'file', 524288, '["1300000000000031676"]', '2025-03-01T08:07:07.000Z', '2025-03-01T08:08:08.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (6, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'vidéo de vacances.mp4', 'file', 26214400, '["1300000000000039595","1300000000000047514","1300000000000055433","1300000000000063352"]', '2025-03-01T08:09:09.000Z', '2025-03-01T08:10:10.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (7, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'notes.txt', 'file', 120, '["1300000000000071271"]', '2025-03-01T08:11:11.000Z', '2025-03-01T08:12:12.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (8, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'notes.txt', 'file', 240, '["1300000000000079190"]', '2025-03-01T08:13:13.000Z', '2025-03-01T08:14:14.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (9, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'envoi abandonné.iso', 'file', NULL, NULL, '2025-03-01T08:15:15.000Z', '2025-03-01T08:15:15.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (10, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 9999, 'orphelin.doc', 'file', 2048, '["1300000000000087109"]', '2025-03-01T08:16:16.000Z', '2025-03-01T08:17:17.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (11, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 12, 'Boucle X', 'directory', NULL, NULL, '2025-03-01T08:18:18.000Z', '2025-03-01T08:20:20.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (12, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 11, 'Boucle Y', 'directory', NULL, NULL, '2025-03-01T08:19:19.000Z', '2025-03-01T08:19:19.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (13, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'pas-un-dossier.txt', 'file', 10, '["1300000000000095028"]', '2025-03-01T08:21:21.000Z', '2025-03-01T08:22:22.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (14, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 13, 'enfant impossible.txt', 'file', 10, '["1300000000000102947"]', '2025-03-01T08:23:23.000Z', '2025-03-01T08:24:24.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (15, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'corrompu.bin', 'file', 100, '{pas du json', '2025-03-01T08:25:25.000Z', '2025-03-01T08:26:26.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (16, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'identifiant-invalide.bin', 'file', 100, '["pas-un-identifiant"]', '2025-03-01T08:27:27.000Z', '2025-03-01T08:28:28.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (17, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (18, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'a/b avec barre', 'file', -5, NULL, '2025-03-01T08:29:29.000Z', NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (19, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-nom-très-long-.txt', 'file', 1, NULL, '2025-03-01T08:30:30.000Z', NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (20, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, '  espaces autour  ', 'directory', NULL, NULL, '2025-03-01T08:31:31.000Z', NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (21, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'Café.txt', 'file', 64, '["1300000000000110866"]', '2025-03-01T08:32:32.000Z', '2025-03-01T08:33:33.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (22, '', NULL, 'sans propriétaire', 'file', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (23, 'c3bfe2d2370b750f358c65dea925e889ad1d07f7c7b3becac6a32186e6619044', NULL, 'Musique 🎵', 'directory', NULL, NULL, '2025-03-01T08:34:34.000Z', '2025-03-01T08:34:34.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (24, 'c3bfe2d2370b750f358c65dea925e889ad1d07f7c7b3becac6a32186e6619044', 23, 'morceau.flac', 'file', 41943040, '["1300000000000118785","1300000000000126704","1300000000000134623","1300000000000142542","1300000000000150461"]', '2025-03-01T08:35:35.000Z', '2025-03-01T08:36:36.000Z');
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, created_at, updated_at) VALUES (25, 'c3bfe2d2370b750f358c65dea925e889ad1d07f7c7b3becac6a32186e6619044', NULL, 'readme.md', 'file', 900, '["1300000000000158380"]', '2025-03-01T08:37:37.000Z', '2025-03-01T08:38:38.000Z');

PRAGMA user_version = 0;
