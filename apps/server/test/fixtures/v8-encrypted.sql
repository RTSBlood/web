-- Base Disbox 3.0.0 chiffrée, schéma 8 (code du commit 1325587), clé maîtresse de test
-- Généré par scripts/generate-migration-fixtures.mjs : ne pas modifier à la main.
-- Webhooks factices : 111111111111111111, 222222222222222222, 333333333333333333 (jetons « faux_jeton_disque_* »).

CREATE TABLE files (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  parent_id INTEGER REFERENCES files (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('file', 'directory')),
  size INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  content TEXT,
  status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'uploading', 'deleting')),
  source TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, name_hmac TEXT, file_key TEXT, deleted_at TEXT, trash_root INTEGER, original_parent_id INTEGER);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (1, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'dbx3.k1.o6h0hNorPONd9G6Z1PQeRCAKRB1pyZO2z3WMbVZkMU3IlTHyUg', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:06:06.000Z', '2025-03-01T08:06:06.000Z', '1150a6b3327a6028782b183c23ca3f5faaaa09bb1d8d00c7e218377441578286', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (2, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'dbx3.k1.BRon-clWwXuSegUXbMrt9vp_jNGE5q0navswqiy-zp4K298EGfgpsNlD9A', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:07:07.000Z', '2025-03-01T08:07:07.000Z', 'c10133f64429f24117be92b0c4661fc141e16db3a1603a3bbf828b5f98ac8fe1', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (3, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.594_BwP9yyAglM1rHK0IkdrL-RORrq0yKSIjko2JOzV8kY-CaupyUA', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:08:08.000Z', '2025-03-01T08:08:08.000Z', '15aac8023dfd42433e9b7106b7a8b4a76b7a9043712fe49f5baa972433c1f10a', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (4, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'dbx3.k1.oGoZCidiQKQ8K4mPckAruJdl39V3nzPu1OqkVrts2nJalp3brKsA3HAv0J98DWOAhI4owCM', 'file', 1234567, 'dbx3.k1.yeUEaQZpWA6R2r08rQMULCKj_8p-c8ddXnpE08k-7tgCfmY0zxMlG8eQtSyoHlv6jDXLQtXX0bMMfXQ9IFKm-SW7h7z3Q87LWmhQrI_O__DiCOI5offg2qlv_bgLLeq4VOTtLH3XbUuP1HM-_tpBnhFa8jAsiujXTU3vBIX90un4rM_SQH6PedLHU562ahliCYqnVwr-MkRGUy9LxuQnCdFH2mo5l4msT2yRAPLhpjdyfO1YK-YC6siQYIMUWVdLSMAbmBn49Ut1kHCc92njdc2GJuaFSbpsM9hWTkT3XqFPa_tbIPjiETtDPV4RuVIGwZN4gzISiRFtD2zBxgAtCE1s5VJ-PflTJuh2MQ', 'complete', NULL, '2025-03-01T08:09:09.000Z', '2025-03-01T08:10:10.000Z', 'd7988db3fc179c4285f3c91badec0698febf880e3fcbf8d4873fb54662999786', 'dbx3.k1.dc5h1rjpYKODjexE9GxfYRgOaw3NAqyCsUEV5I8fgKnKtkI70w-aKLQJTnFsLBVn_fwaY-dvC0rTm0Ou', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (5, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.6_sCq_DxoeMahS6JFRx0APfwkTjDYaMkRHq0qx3pcsLo8ni5XpzZhcR_emYgdBK-RGCNhRY', 'file', 104858534, 'dbx3.k1.Md-xAbJMhppPbuvqRh-IrJKGImnh5ri4V-OKe_GBWTj-ScPdC6EIe1ixX4Bi0dL1R1pPzZBFF7quTFJYvJYSnhfG0-vLOl6JuHo21nR58sKfgG7sZsGJsxoVnTLb4oybZqm7M9YnbpE97kLO_BdFBVtQQuAdQh6N5d5BaDDP5SzWnc2ywf9mRyti2ddJvpTz2bo3K0PxE_rFuNKl-e_3kPNU6JR1q6rjwYvRfUcntz540pGUapOYVW6Gnry5VZhtSXDDi-tyyKIaiefuqpxCQFF7-dBQC34El8O90CVfobGQw8aM42kU6-NT39sqHa5TndzvRfI3sLsyOl_jxRaJakK_3UldHk_wG8IA8LbJX5DNWL6wJTWrbiuFi_CusfDVEgFEH3Z93djv1NMwwkPKHSHOjMxLW_9kY8GTOod0YKgKWsflzRhpMBWtXYcPgQAhiTRurgYz-HxwV0B9IlGm_pitN7NKja4oPxOi5AxtPk9Qa3LYvtPH8QuzplWCDTvuE-a9c9y46nuMuoUYqKl3kMN5qAki8p2NO36CHukEdztihiVZvnL4m2nO1zCvm3HsbEnP-6lDnYLnr7hU-Dp25Fncq_h98cGGjjN-6KMl8ufy8TUBPBk94lp467ROvGPsSugflyYVxOLB-U42JYxAQyvSMZHgfprNoMNiD_WOJR08zwuUjw44Ufs0dhjObigPRS-6Ngq1vAb554G9dKP9aSUDrxCuKbOnCtWpvYNERwUI2hQfxc8XTD3VlmAyciwtVDe_IW-I51Ll09KY5G8wslbaBmEKWH6hRvRjymQWoQDS26nej3_VhxMamuUvEdE2uiz6cogWsmot2db9ezvnxyThGpyCER3fZb5jSpIJPKv3p8yne9YI_zI3vKcv8ZoMvfjofvrY_-rHGmI', 'complete', NULL, '2025-03-01T08:11:11.000Z', '2025-03-01T08:12:12.000Z', '8d2ed13aab332f9826658c83fbb4989b1f58ee0e039b8ce8c76a61d3d0ef73a2', 'dbx3.k1.kUxQ7wbqrV53SlVJRMJq9zOye3I7YmPt76Oti1INA2BF-uCWq6qHKlfi94yyrAaPJs9Z4vczefLbyqis', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (6, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.1huZ8SMBnHERPUKC5p9tjhm7-zWus-ufu1G3iEyYMzPylSRv32YOBOPxP4TyNx1y6w', 'file', 2345, 'dbx3.k1.VP2sV9Bcwg6OwvLoSTyE3Mm6V3IWi9JcoNeD6tJJB36wzlslYNKRFZCINbnTg55Vhlj4MYnuLUwVYDjEEiMO5hz5EQgQZj5KQIVXJaDHzcC7r9qVin-aXCB6LTxU2UJpoTR_4lJnwYdk1vimVRzqf9XG7cn3ClG-LtKNVB5BKQiVsu6XbqSJXDkxDq9MsNG1CT8v7WsJctRkWrjPLheLSa0pzIl1djRzJlUfZHIbuaOnoHPiEDYr9y97GwHRdyg72_pSHF8g4KVfJtCBtBvRHqgjeZLHvkJJvSByAC3HmVldEj_oGP1ENoQ_sD3YT0Wb8lN0vsrx7uINlWf-07oDOQMic8Dbdw', 'complete', NULL, '2025-03-01T08:13:13.000Z', '2025-03-01T08:14:14.000Z', 'a6750d3f4ac751474fa4abd1f9c85dc2dff8feb68b41ad93cc8e7ad00cb8e123', 'dbx3.k1.qdesKZ8YJqUQFehhfOCRKCOomFO8p8aSjieFQLZaWfFA_AJVR2M-znXPXgaNPzBHcoV1qY3aMT4eddP5', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (7, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'dbx3.k1.XKVJDt-yB8zwAe9PTRBFpuzeWFwKV8uGJirKTOuMY5Chyx-GQqxDRYCfEwA', 'file', 0, 'dbx3.k1.aGoFa1RMiGJq2n_jheiqm6XkvtJgIy4eGZYrGLoKtxL_v-iuFkrYZ6btTf-VSA3S522Fkn8MpmC5XIH65kuUD3jlyac', 'complete', NULL, '2025-03-01T08:15:15.000Z', '2025-03-01T08:16:16.000Z', '8a459d887bd727f43844d0620960ac1fcf7bcf609467f73fecf856009e49fc0c', 'dbx3.k1.Suygj7_BThhUxX0EfJiNwECCWvkHwVZmWMnAhQTHjjuqd3e2lkEpaB3ljUaX81pAcnVYeKRqKUnfg8HL', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (8, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.bKM3JYsCgeqyC4IoIpgfp8OfBM7VdMOpsfIdHysj0wViap8ubvVOScHSDhigysU', 'file', 60000000, 'dbx3.k1.UJWDwzViT3C4OCUfD8iF7foZYnADXjnROoFAFTaDkdEAxDNnuQJ2AC8ta9RoNdMdbc7ZkWsxCvq_wrqMqs4bWXj6vsKgO76BoLsTQaVzCUPSJm-ElzIk28IBfSaoaCenIUAeRmev_ZwrF7sOIW483GmKGiWvzHUkYDpra8X5IKxIGmDKSUV4nN9z7QkF6_WODBDnNUP7biwvrfNKDDF_fwvPL3_r89iqAFG8LjM9RTN_MyuPV2dWUxn7oCRO4RP8fRf1geTRbOKvLusyObZ4y7EcrYGZF_jJFAn6SWoMqejcH6h0_wqAhByEngmiqanXB6EOLcLyo5lrPI8_lB5uoJjQRK7XDbOhhG4e7C0orhYFyIrp7CQ6oqThMfaq4uJaYy4UbvlJ-o4dTJuc5S5xbrVPtN01iG2tudoHNQuQWZTKf3WdJBK_31IrvHvmCzP4-07dnLjVkNhH_0Yx6BDkS_y7CBpGoYG9t0nWks3HYSMj2jyTOjZX23TAYOjANIv8UvpDGgxxK3DqmwXfb4oRMl6yMct8oQEv1AG9h7QBdFXzwbqcyimscj9jZUEHcecNhgNmQHMPZxh4TfZ0FVFRxuiLJVA5Ce76nCvfnw8Nxod4PPnaJpoO8_YCS8FUcugn', 'uploading', 'dbx3.k1.y-7aqxcPa7sgdYzJ5_29q63CXAW9weGghKiJriOrzkCppTfP-kYx1JYI8gEdYRWGPpHfwxk804ogXyFwMHXSjafWbNtiX52lXcSMzMm7O0D87DhCx9GtgliembYDKjK7-AjghcjFxlitI8GbuwByNhdbEnjos9UOnVyIb4Me605Bu7mi2FY1fPh89DpPVYLu33VO9Ny1AtdVTUV8YaE-Y3RjKUeKVhyPioqWOdj3VozZ3e8', '2025-03-01T08:17:17.000Z', '2025-03-01T08:18:18.000Z', '8dad7c5384cf4e3009989d274de7caaf5483fc9e31b81f2c1892a5015ab280ee', 'dbx3.k1.H8jcdqmvjWaZC7bNiQV7KfFoVGIBol_h50SAKBMME-okkW8lBEeO9pabZaBWeA5PFE6-BiabzgkAOLLm', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (9, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'dbx3.k1.6GPyQe14CEbF2Hmy5R8a0m7w5FXHIm-npod2dCCSnIuvX4-X', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:19:19.000Z', '2025-03-01T08:19:19.000Z', '11237b8d2881b9ab49b2d423ac1a1f6d63a2b904666ee4b922b1dfb63f37a57e', NULL, '2025-03-01T08:22:22.000Z', 9, 1);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (10, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 9, 'dbx3.k1.lfy95xEyNFCU67QjEUEC1iizjbzt93L6ISr7VJ6YlTYA700N7v1WOCI', 'file', 4096, 'dbx3.k1.alUlYqxEwSakaYYLNE879-X6XxwMEV1bJV4MGwh-XK6vmM_ZoIuZeDowbDLwYtZ2kugWhwxnVGHEJxbNzBurEUVBVn_2HGn8AXdjfl0Ck_Ghx3FT-MQ4e-eDTGkxZkf-vdPRQJhBJ72-8abOKRLyx82fnOgkkN3Lf8ZHGdTehhrfpZvyi-WViJWHSwqtQBHPX-oO0meocabPviJ4xxzcGvZdSxsQcfa_VdDoH63Uh0CXLo7cilpfL9aYdqkvB5zSZ4CEAlblk_eHUf9D_rhDPAv4aA41x2JmQsEkPl8Mng7cTy3WOGqbj88c12O_CuDSQhBkM0lmM3Y56CWPLfwIkVvI-uc64A', 'complete', NULL, '2025-03-01T08:20:20.000Z', '2025-03-01T08:21:21.000Z', '2ad5d4f0010b9ada74d7f90dac43f3e5d584d0232c3da66a2e607fcf92b9acc8', 'dbx3.k1.PYhvKDZ8J3aS3cz5qAFF1YsKsXcjGpm5HnX8ioCjNJjPnPp_OKNRbDVrVjHMcHhFWcMEYCNeLoee_uxt', '2025-03-01T08:22:22.000Z', 9, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (11, '77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', NULL, 'dbx3.k1.3AUvhpp1-n1-MmkTQRBFfRS7XHNaqL4_5SHJ05q3p9ARgpnoijE66Q', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:23:23.000Z', '2025-03-01T08:23:23.000Z', 'b54609f09ed74caf98612cdfeb8e0e29919aba6272dc73a0de494b5e4b329c02', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (12, '77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', 11, 'dbx3.k1.6QCvHwBmrfPFspIiLu0pAF7IMXnQvfRqispF1Kav4nlRuiHW6k9gJA', 'file', 20983865, 'dbx3.k1.A6dgXxyXrpzT6FtRfjH3wQITB34tqL1UkcUolBA3SeU67iMHvGmaLEUvfpmrDPj2B84iP0BwfSn6FjVAEcZQPqUg3dOPwazfh_V5gjgUUqesz-W-Sriu7hXKDEMTw7w6n504WxDZm3S_dwt_omEVPf9ZNgcXGX85LVqapI79owUd-OtZOPGxHOHAvavKMANh8j22emf8K4_iT9qFzfsPbeL-kt8iV3UW9Fyfa-eC29yGKd12xhRpocHo-CVLKLgh-YNjw9KLc0w0peSXi46Kl1uxj4UHD1wXDlDQdOo0CBf9hsSEhxf3v9pI-QhzbaltHcuScaGDmhOzeuPnGvujWteTT6bpWtiRqGPTgxWJ3TA9zpJejMfnqnzUpg54U5BYAxU2FBzkOImL5Puv60v76pD52enogt5FkOZlvVCjV7kPMcDNklZxlj26hzJ9S7RYaFOWmEVej8UnjYTHPd2qi8ovXS14c_uWhwMrDo5Oxx_tcS4DDpiwAgZDqifuxoVmp55R33bLmfqNoEAXOw0VA_y5Pb5U84f5dvhWVjNphmXnZtGUVML33Lzq89l7h0i0HUUzNvUV8PUTRHJ5QH6ITRpA6sFKgHlx9VlL0pYLTLg', 'complete', NULL, '2025-03-01T08:24:24.000Z', '2025-03-01T08:25:25.000Z', '8283782bc5863e04d05663e89c1543cb80ecbedb60d55e67a3decd7d6206210b', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (13, '77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', 11, 'dbx3.k1.4E3xfC1bBYoQHjSuA43sBuWYSO45irfRaga34gPQP4vk0vseKxx1BRqgbKLtWw', 'file', 300, 'dbx3.k1.dpeSAqdw0OqhXdw8mVTF9zKuqP61e2ChdnpLppxmZnKQEvEEaH-1TK272BZ6aVko605WC0D0K9r2qjKUXsf53nzaF9AG-peIWg', 'complete', NULL, '2025-03-01T08:26:26.000Z', '2025-03-01T08:26:26.000Z', 'c63078b2c21acdaae59afaf46aacd64539c0d59b5cdaeff75db82b209c5da540', NULL, NULL, NULL, NULL);

CREATE TABLE drives (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  chunk_size INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, chunk_probe_at TEXT, encrypt_content INTEGER NOT NULL DEFAULT 1 CHECK (encrypt_content IN (0, 1)), backup_enabled INTEGER NOT NULL DEFAULT 1 CHECK (backup_enabled IN (0, 1)));
INSERT INTO "drives" (id, name, webhook_url, chunk_size, created_at, updated_at, chunk_probe_at, encrypt_content, backup_enabled) VALUES ('15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 'dbx3.k1.9DZCJbtVMVlh0nhESGg2YJxBY3o6efXHekUF9jmbgiVgb3HZHtjGWsMaM2YpPfzPm3kzFA', 'dbx3.k1.GS0JV-vqsi_tuGwisX2FeRcq9Xy-zUZ5cHNKq3b5x6T_4R_h_oEgeU9yiOwJJ-oAlT1ycxm2oaNdRlq3ahmFLagrZQ2KHjA0L4k7PFKVVzkQRDL4QyojOsQ9NSq-tyZJFtDCFHQ6icF8T8pvAri6P8tK2Wh5DLaj0jAL_ikOX0mY3v0s8yjg3K-tSKZ7Vo2ATmDYkw', 52428800, '2025-03-01T08:02:02.000Z', '2025-03-01T08:04:04.000Z', '2025-03-01T08:04:04.000Z', 1, 1);
INSERT INTO "drives" (id, name, webhook_url, chunk_size, created_at, updated_at, chunk_probe_at, encrypt_content, backup_enabled) VALUES ('77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', 'dbx3.k1.jrg1qnhSkZTeOjBcZW-KiMDyndb03aG5TXGCZLEHBzAUD3LPHnde1dj4y9g1', 'dbx3.k1.PX3SmjPP4vWEzGu0GmZQvlAJP4tAfTTndvG6dk9fvwVqDW3gGNpMsQRKDpeYrRSPO4qqzS8lFga-Iko5lEMUClFGDAnKRnpVmnQH8NqHHWHq6l8CQ4Nhxb8RDfuIm7_-IOcqX-NsEnVPp4BKtV-SukycbO4LuzBZvQGVst1FdsHgBWWtRq9qUORc-FHy_FNRGUxhVw', NULL, '2025-03-01T08:03:03.000Z', '2025-03-01T08:05:05.000Z', NULL, 0, 0);

CREATE TABLE keyring (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  kem TEXT NOT NULL,
  kdf TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key_enc TEXT NOT NULL,
  dek_wrapped TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO "keyring" (id, status, kem, kdf, public_key, private_key_enc, dek_wrapped, created_at) VALUES ('k1', 'active', 'X25519MLKEM768', '{"alg":"argon2id","memory":1024,"passes":1,"parallelism":1,"salt":"8lwkPaebX9EJRvSB2eDVDw"}', '{"x25519":"MCowBQYDK2VuAyEARaDX8Df1UP41ogbdhb1TDHeoluQIArhhsncezG_R_lY","mlkem":"MIIEsjALBglghkgBZQMEBAIDggShAALKu_6HE6NWZ0U6XYRQNjMJqIhZKLsxbuohT3RHamdZW8m1yARAxEqGt5cXaDHUryoEFT6zN6mwq0AyJbu4f3qhfcTAv891u0Q7cH4bXN6iZn0mKkkbZi40vm_8vghWsEKlQZLhTRlim72COoVYxeR1VpgBmDiSvbOEbaw4FrtXrXr5Vmk1moPBQZwJdsXQW_h7xDrrCyvHac8hLPtxr6PcJVz5wTqDACPLRb_UwlTKiJAGIsNBFQyyd09lhwDtnYz1WSWCgtnww8WzF0-FBimpwEs2M0TXSIZnAcDhKbIUNyIHbYTVi57ai0qaq8nmF1eZNObotmM0uokLcS0gAyGkj4P0JW0WAhKxE_yFHNWgmBYTTp8nVFYpNs-kzYPWRUeXu-Ihvrg7X46JCcEFeKC2T0VrqE22ojMiqu1QL4UxripVHb14bj3nav0SFUCEvV5klh6LTDHFA5qBW-4yu-LYPklpIV21Q3vFT8cAXR5zHFfkqL-5lQWSj__LE6LhSpl1EVxaHwgSe39YoxuLs0oWJdRyfDV1ybtAEe3kp9YnJzj8uFogMUyBxFmhiyULtWP2Dxv8qj2DdTLgDzTWbu9AyIcxkEkKRRWVF9_bz_6CplKCMLBcMe4ppLTrSa5UlqWiFPHxf5hRgE2DygI4tulGCh45TqZYru7rLJ5Dl2KYTxHje-S5Iiu5Aj4agJsHED2jr8FjMd2AE07Koqh8TslhRmkZNvj4rPN1JEKkLz_gC2iFVjDxuRLkE6i3fQUjDdG0F1xTAbmYh2v6XlN0xekoKr5JnmSbWr4Qf4qIELBqcfbjpvBjL5wKRWeMG99LLMjkWH-GfR66IaMyy7kwjNZpTglYXnUpjSlmFEIbpaTytW6UVt90Vu_0jLJlErqcLcWLtC-0AtqLG5fqZd6KJrdSy_HlGvxXB1erEDKVgZEpkOSFfpU2WyZEd-SGAPBCeZfomQU1RMRoyY3LNFODU7fWnhcLiwQHZQVZxneXhsErTmqln3R3jHbIgdAid-vZI28yf2ojz0MXKwSHJxQUqgamaDKDpuwjkN3gNZtaknTTBOhFAD6oV22ccmzSLTZhX0UsC4QVrXK0hmWmHs4WnGNYIrQBYkZWraD0fgQonzbQEbWcCSk1ps8bRRExWZQVEyGSemvBuqTnSTBpSEp6qurVkYuirIJUqKyChpJbOf8Fbo23EsAyg5OIsR0EPjCXy_niJmfiLioImGnWJ9G8U3V4Ka0mDTg0wDmmMA30PFT5Lcq5hV4pnXLYHT5IPzNJUQ6sbid3V53XqmwqMl71jIaJzF75L4-ogjaltULWYMj0XwjydZYUwr9xDcxccBznqNX0Kui4f8gGxlahX76yoi6JckerX9-wQ-XWgb5pvfdhcZwZL72lAC9WMG2Yir6QGQNKxJJ0n0xxMNo5yYnzSEMpr9NWarsaLyaCqqCsYJe7wOOqR9yzlJHLRBLlfRJjakjrOV3iPhIcY5d5l_U3R_BkuMd5w10UWvfXVJDkWEQiKY81V1Z3lFgTYjTQPi2Az5mqozcCSmFHlEmKRCCnmxAC3R1sZfIcT6L6_eJv3McL"}', '1AtII51EeYZ50ldn9Y1Y36blTWSmF8woEQX3Uo5zIIhAj97X6FYBBYwL-wpiCA8odQ3xiB7nLB8Spe7gT6SbL6JhHYMh7YdZVCj1G7UrAKHkmwl6oWKOxCWog7TYnNq-wkf0R2mP8Rte5fCHzHHneYx7SmaUG64yE7YyCMC129heKs1LCrFSRyUYt_JS-NTzlbUQLH0SX82qXh5decED2odPXt4LS43GgA55uGyIosNjE_EqnfZ9r5mZ1vciWFJxpda9-zyGvvwmTtufSt-8swXOKDuQ_XRSnPx2bZe_SVLpWynT7a1i', 'PHh0oITaaDBf2HVzheI0SanlKx4wSd1rJE_7_Rcv5Dz82W-7KbtEkv1U0Yk02tdMKpFWB3yklYHz-Y0cU7_EGeHtTPIy0v9ge2KE-BR_o0QsQtqY4lU-srHjNj3E5vESHvOr5fsOTuU_OZDiTsk-mdW21UfncyQep0noW77crSD2EoBqSV0Crc0pJ57Gh4Apkm9QJ6u-xO9-hciFD8wcPFtW7K92xG2V-8J4Z8mw5XDfvnBh-YCOt0UJC_lZNv39wfvnMqpzjCXY6-QBLJRMIdvP2fHbS5CqZN87uWND0l-vNCQvqkBPSndz9-Fwl_xACACbdVGWwMhh79b2PvMd-p6yLQJEMZN5mWK85le3lS3jZeCaTUM5hhEmGTCXmSp0120sDWw6LkQJdbgh5xCtaQrgffFbwVDjS-Imv_ku9RU8lT8M46kr2GAjLJnfDlrL-Z1ZBYYuN8jBKjXgOY1_lX6C0vfckXAZkefU1ht0fCGVznWtVpXPykBfPnemy5YhwN_Ml1FA_KUtB63PXNSFeUszqvX-GeGyKevE2pQFA9UqtCctaF3Cf3yM_QZ3tqZvkSTtOpBS7gk6dao4PsRLPsdZmt98GEOf4FUr_vf8ec-BH5s2j6lpvuplo5PweEcvGMYu4GiBVFDF8baYZVUngYtM8ZgKt32bhkErnwIfP5QVn2VioQx_Zan0TVsQUZTX9nJfnfwNWmB-4Jf0NQ0JJlcn8N5_BCghBaB-lU_QRQ6jvPBbXN1OGBwJEcpy5TTKDqb8Y4PAqIkNfcybkjpaEjoCvkw_SJPGCvRi66qGn-BXKC6CTvyIgr2gVD0riGhxuSQcLDeMmyGYPeCBEVARb-ubZqhsVy0CtZpdz4xq8E_Z5O9r6QLkFS8mTGc8m4Q40Zgd8eNGrb_JQdueWjeN5qb_Wjtnk4WsEMY87kemwx5LbLerGVrdah9boRNdhtmuJ_cpUX224Y4qLdSxchOHz9fvudmupSpolU5TVeIEc6a0sczbJdteuCBgOjFyVOA0RrmmRxRbcIDpemiTlQGan8atSwCogQs2Umcl2pk9cy5DUkXrHpDsEqH0gvmsYhJNDR39ycOAArPKUd4djm-eF_n39EbJ1tZDcXmG4Dso1s7xz5AaLrKxJdtrDdKpmCZCB_PyB-Ir90A6JkR4aSs977uaZdMX8HUIFF0YpASoCN3JwfHmuhMExeomLzsUbv79E7_rFt5cUN6F5YwZbX6wL4vC4_ueGxMEyfJm89vCn0pYzwY4U-X_VsApYD6GZowrk3k41YR0_OzkSHhT6tepy4rmG0Ehw-O8qbm_ukg569dXjec6S1W3dLKjOpHjFeCNA4PDBXmKREfLcG4PO3hXvybjxd-6185q-E6LMFKpm9BHJfb5tdAvnKXB8SfJ_YmiVhzReZdj1RtX_Oh5TKl7KxRgVc5YPDMND5qN0Al5y2fhNRhTjny79FKDW_bVXwUhJrXMRxAhCpy59FpYQVpZ9YKAfewK66RNPCqWg8BGT14jRFe3TmYyDBpRomv82CR_hvvoSEbp3KtQRQXuAvuKtv59TISNg5CTTwjR1g', '2025-03-01T08:01:01.000Z');

CREATE TABLE backups (
          id INTEGER PRIMARY KEY,
          drive_id TEXT NOT NULL,
          manifest_id TEXT,
          parts TEXT NOT NULL DEFAULT '[]',
          size INTEGER NOT NULL DEFAULT 0,
          content_sha256 TEXT,
          status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
          error TEXT,
          created_at TEXT NOT NULL
        );
INSERT INTO "backups" (id, drive_id, manifest_id, parts, size, content_sha256, status, error, created_at) VALUES (1, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', '1300000000000110866', '["1300000000000102947"]', 6789, '28ca840904482702e28abb41f2bded487c3dd5d837485de3affde630b365e57f', 'complete', NULL, '2025-03-01T08:29:29.000Z');

CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
INSERT INTO "settings" (key, value) VALUES ('passkeys.userId', '"_6Lj2rVib31TEFcKKhLB3mhB28gEwggbPmyxbAENKIs"');

CREATE TABLE integrity_reports (
          id INTEGER PRIMARY KEY,
          drive_id TEXT NOT NULL,
          deep INTEGER NOT NULL CHECK (deep IN (0, 1)),
          status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'cancelled', 'interrupted', 'failed')),
          checked_files INTEGER NOT NULL DEFAULT 0,
          total_files INTEGER NOT NULL DEFAULT 0,
          checked_chunks INTEGER NOT NULL DEFAULT 0,
          total_chunks INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          problems TEXT NOT NULL DEFAULT '[]',
          error TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );

CREATE TABLE passkeys (
          id TEXT PRIMARY KEY,
          public_key TEXT NOT NULL,
          counter INTEGER NOT NULL DEFAULT 0,
          transports TEXT NOT NULL DEFAULT '[]',
          name TEXT NOT NULL,
          aaguid TEXT,
          backed_up INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
INSERT INTO "passkeys" (id, public_key, counter, transports, name, aaguid, backed_up, created_at, last_used_at) VALUES ('kdrEeJG7Lsfp-8FWZpIymw', 'pQECAyYgASFYIEebGCBqjr9tCXdV0i7IZ1HVqPIR7NQgfOS9aWVYrZeuIlgg-aLhQsiCNZTYLK2xnJGgUQpZv-tnZF8ZksMvN7miFco', 0, '["internal","hybrid"]', 'Téléphone 📱', '00000000-0000-0000-0000-000000000000', 1, '2025-03-01T08:28:28.000Z', NULL);

CREATE INDEX files_by_parent ON files (user_id, parent_id);
CREATE UNIQUE INDEX keyring_single_active ON keyring (status) WHERE status = 'active';
CREATE UNIQUE INDEX files_unique_name_hmac ON files (user_id, ifnull(parent_id, 0), name_hmac) WHERE deleted_at IS NULL;
CREATE INDEX files_in_trash ON files (user_id, trash_root) WHERE deleted_at IS NOT NULL;
CREATE INDEX backups_by_drive ON backups (drive_id, created_at);
CREATE INDEX integrity_by_drive ON integrity_reports (drive_id, id);
PRAGMA user_version = 8;
