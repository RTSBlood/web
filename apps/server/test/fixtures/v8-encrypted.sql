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
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (1, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'dbx3.k1.Ii9Md1TJdPpIOAlgPeeYzYetTrkv-d8BZYkJ05Cw6Iko9a840A', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:06:06.000Z', '2025-03-01T08:06:06.000Z', '314d216542583710b1354d313023ff547fc8dfcd094c904120ba99d42d6b06f1', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (2, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'dbx3.k1.jwJvCKFmWAQYpy8u_lDCrkHiI1zxPYagRX74gBe68cudVSHWF9b1BJ4-uw', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:07:07.000Z', '2025-03-01T08:07:07.000Z', '5adb4013c8e41289e43f156f2eee0551a242037a50cc3c49d6c197d43667f215', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (3, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.1SUHKI-8OV0ITs8J5W2ilga6rvY1Y9iSWya-ha_L6XnOq7oONd6h2A', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:08:08.000Z', '2025-03-01T08:08:08.000Z', 'cfaed5b8c55e461cdf6650eb9fa514105cce82839999942a2b11e26e275407a1', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (4, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 1, 'dbx3.k1.EZ7C9gINtepDdq0Sz1aPUPG1bEdepKp1IDXJrXEiJtO-4n_igKffXU6QIOE7TgFV2BTpkO0', 'file', 1234567, 'dbx3.k1.6hzV3Wh4dSA-22BA25WNIPzV_HRMKM8P7IFRSYaGZxwr8FQ3TtEZRrbmv_JHjmcmiNep-OVREnCDk30m_V3OurXPqyoBW1W6P5_o9dl_GU-tImcVSM1BqZ4pro_5hIcb3RcQPngcMm0R45uA_WTz7Eqsn2bscIlN5VM9N8Nv34Y96y72m9ulPiQA-jlCUOwK4_Lb_1mq82ejAGuBBoYkE3KX9qJF5tsC3lcQfK4CZBK4Xs5GYagRtSdglYs55nfZ_np4zsHBwpu9eZhZRs3ZJovhM6gsFa2UMXAklP7nzVYpnzUSJETbDqF4Ff9ss2UuACTktN4PpXKRXtbI13YWTZ7khm9cXyX5U8A1Tw', 'complete', NULL, '2025-03-01T08:09:09.000Z', '2025-03-01T08:10:10.000Z', '8e3c901c6b79dbae57e8db9a7a59d7f83168a4f3577e92cbce980c855e49f980', 'dbx3.k1.GIm8ejeHWVgSTRNlpEo93Nl8vnRJmyPkVUxRQMnmolFyBW3ApbnMw8gX0TGzxSDOYza-QQIroQv8JL2Y', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (5, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.Rt1JuRAF6SqvBexbRVLsKZOOGaHedcz1R8-tfdVbZBhKmbdpyaFB_arwjxs8DJgpD2B2W-g', 'file', 104858534, 'dbx3.k1.bf5uPAobID6ShFeTFVVVT6cc3yOdf2X7DpzgAvOWBE3YZ781bjd6yQHdROK-fUEt3hv_6XheisyaBo_SekSWoXVYjRkQLM4_M5n0k-bcjcr7fx9BK4Ugd0QnBFGhcRDBFY3uaCr5Yml9W6Fu5L78H8eSbsSPl6wXQ9O85uxFOaV6oLg4qikCOhTstZ0ID70RayIotHqVdNnqJkfwp9crYB7UpKwWqmnt1f8XTfUMvhdXtnEZ0vWXk00RD-CHPsfC-RrBdwdBAkIYnX8ArbuhA9-NWQ5F8pMK5PIyA4s4BSCQ_lemeodVWh3UruFlhXWabrg_b0AGlm3_oLR3yOL9TY_w-3G-E_wkW-X46u4niXUvDwvo1mslKLoaVerS9n7Fed_M1WmhTOV0T4qo7_wXbpZ12gppdWe9il_L42reRgbFStJdt6Mur4Lq44NPPIRLQGJkE-AMpLZ48PnfkV-WvrBJLKYsHDEtlaXWithub4lXLaqt8zY2gWkzAXobNX_rOfNTkXmXmmWUUnzPSMLrBLgeun3O2kk5ZJn-1NXIonDZmH0vXVvFOh9FU25rqUJTyFf55oMHVe4xnqPrvs2r2ByndPvlzcKxOZ1TitfMgaGOK62-ELetTpiT3jIM19RrGVx4RFJoaVbz62MYGTII1mQWNNmasbeVPGgda6elE88TpzOT4bVIsEqpbqaJX5qbgefUdZ-CQMUaVcpdFVSQq6ohviPGTa9tVm_qcgxg5Dfx200gLnxhHEVPiBw5tb6HMTpfCergfzyBYaePktxBEOXZ0WDynZwK7jwOMP2TIWJwlVuzHUtxC-ULFTNMT99XypJ2Hv3lpG0luiqCZQotgkyMFlJr4MULuVhRQaT6RvkYriN3UnGWpZ_3GYjxQ6KZhI9flMjSjaUpAq0', 'complete', NULL, '2025-03-01T08:11:11.000Z', '2025-03-01T08:12:12.000Z', '9685bf9f52aa25a09c98f55608cbd9614334805a7f191633abb5f3d742096b3e', 'dbx3.k1.Vm6Sb_taFqz8kkpakTaJe70n7zNjKhvCap1UsmLd-YZTDO0MlTY_CEwGubbwcOu1rBnbVGdtzKuMXyPW', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (6, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.176uQTT2fEw3KbxTiX1wOuisgrojD6H0qGRpqLHzHjVvESUAqAMBJYsCT8Hx8u2cfw', 'file', 2345, 'dbx3.k1.0cQQHm4xTOnXEvHgejJJqibourBUonTKY2XRheKIDHd8ZNy2OA2FoODNmwC6DJilh8k5W15rqy5kIzhTdkurEfvZ1esWI2ENdl0Lb5_iTwDSoHVzU9sk056bJQ_naytFmcQ45Gpbop0LCv7LeI4xqy3qiUGAMZgr4hUnRCJalaUyYn5OoWFPC8swS8cixhS9MsSXItU1mI10vgf14sXjfq12SLlGzKqAywL2W25uAAd37_mR1YUWkBoh9NUx5a2AAbiSl_jdU8UC3uyx1By4kQ0mCABZdpYqXHh2PAay7aKJYdnxr2xePEs6GIbyKbLHV-vCXP-tyH2ozxlbB7lRTnqLGLDYAg', 'complete', NULL, '2025-03-01T08:13:13.000Z', '2025-03-01T08:14:14.000Z', '9a5bbbae165056d1222d5f92b805f858e2f457b30be9feee95c9b8e372c90a18', 'dbx3.k1.XQd8m97KJHLAxjIOIASAt_TdnW2nAIX838LHQviaYORuxg6NYnm1MXBd-WgPiluI_5KVSCULuEfXtURd', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (7, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'dbx3.k1.5yMLej1r1UVLpsaRW-A7EkH7BK4FRB_SubTB70vyAB0ypd-j1sDo5XVPJpw', 'file', 0, 'dbx3.k1.98jW1Ul5U8_u8AR-OD88eyrcrkGFCC_wdR3Mw5JpNNW1V2LxnsVXQCWpqWx3m5DEAttT7oe-1SJEtwEVF-V1NolPzLE', 'complete', NULL, '2025-03-01T08:15:15.000Z', '2025-03-01T08:16:16.000Z', 'f344a73c9358c4f942ec5e00859c0c54066f5e2f71a8d7ca9b16bc9544ff2206', 'dbx3.k1.PLl41jDglzoIlqMJAZ4ZJkIJLGdeQfvG5g7q-ZSidUOoikyZYnLkazWt1g-IQEqJG6mF5Cc-eeouqbag', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (8, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 2, 'dbx3.k1.1eFUff3Pgt-Lt8gjWT-dYb0ZMWemFkeOFPxzequr-U_-xc5Hl7XDMUnPj3TJMWM', 'file', 60000000, 'dbx3.k1.tLbkbqntReExkL9jZUKbfJ2mVKUC7E2gZ8L5lNfO34kG2NlK-fgl08qSt1eOPK2xgA--MEiStGpJARgnbMpLojxC5AgAtOLxQH212us3Rto0jaVWTkX_iPqNByVrEXMcGSwyuJtLZbBSQszIHlWf7CgpmR9vPtydz6YNmApSR1yXdqe9Bg94qyrigY83RW0Nt9yodHJoFh8O9iwZJd_6WZ2DG5F0JUcrBCH-Y43qnAmPFJYu7PVYzeBnCdsVo58uk9zP2dAJyJ4ATf5NOQ43Y3AoKFdNHqMKhCrCo0UdcP5e_Ha52XohfcMmkfnh2LWkrACsc0WWQBm4D16gB_4hmrPvVADawb_ppMTslTRDB4hWHWkd2Jv-junvvu6neZGgJwKO0GZ8me3oCHRDXNbvYx21yG1MBa6dVbVCvOy2uN6iDJ80KEL1LgtyPQERPyW7vcJCiLvOQxRol-pAk0fi1CNmYF9QlrLgmFs5W-rrE3Hb4KdNpCaLbB0yiAjMVEWX5MZVXYBo_oBsZDzqhuJ1IkGfGCpiY8cjnA-4n3WahNV3548SjtxTpoU2-QuIBEk76oGlJD0O7azpt5g2raNjH0XdlkOX_--r76KlTEbKPCWI4XwyDzROzmdp0zVUf37g', 'uploading', 'dbx3.k1.TswXqrUW-skF65IvN-_nx0ETZ2Ml2jRLHy9ECLBnGOZb2REW1nz5BQmbEDbzzA35N6b63kyw55LJh-T74fti3h83iHaHqAOpK2FXdQ71syDCmLhq2amMeUIFAvmzIc-Q36Dxr7alSXNdM6qFPuTMjto4iaEd0hv-HS47Wmvz460h_jCgC6A0URfc2YtFhbe90skzxnIYghqdaUVoIdAcZb_rnUN-22IWO1o9hAQFpUoNhJg', '2025-03-01T08:17:17.000Z', '2025-03-01T08:18:18.000Z', '78e2457e33f3521341aea1fef39954567a04fe160103510d93db65a79a820c48', 'dbx3.k1.9jWip_IN9y-cK9KMPCBNtbPtFYtp4lWZwGLlkOAi35OonBLYaUrhUiXXrBvhyDYli5es5dpbNJmPL30u', NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (9, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', NULL, 'dbx3.k1.lOak3-DuayZ8ES3ciZXg9c7-4JdYPxC96-EEpAeB4I4XBl9z', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:19:19.000Z', '2025-03-01T08:19:19.000Z', 'abe35e3a103d26d8ec42efa08c93b6934d92676937f93da22f6e8dc690efe53b', NULL, '2025-03-01T08:22:22.000Z', 9, 1);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (10, '15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 9, 'dbx3.k1.-g3p2jr-rBDRdejW-6pr6WWPy6xYprVSDhMOvSStqzN1UsoR1nzIBv8', 'file', 4096, 'dbx3.k1.pm2vFqTEQbMHchTJr-RYO-QxoPc2z8By2b2XekuqVtMFr6wAidAf2fScnbXQ4PMfv21prrKQV95pReETp7g5v_6Vt2Qs7LoMWWBeyd4gZ-ghue3daGuuzwYViVWxQeV9Ed4CO2gCTdmRxTOeVRuqPcEgkxHm_QGzCrmGR3izEAeLZrEuHE3K2q5sdUTte4GbcaMiR-bbdYwvQB813WJp1qXVHI8PLA7XaiKq8eBItpu6lx2578KK75ybifwKgE5ZTSjQlv5Rzb0JRvMG3y8lepKy0D8vdt8p9p3dk7wePJIaJ8IQXvMgpnyr44vGpelPTfjJMJe_-libQEGH_jEGEnQcQewk-w', 'complete', NULL, '2025-03-01T08:20:20.000Z', '2025-03-01T08:21:21.000Z', 'ef40d03847b3034e675577d3703c1d7ab34b065271c69ef3e95145b172c51d11', 'dbx3.k1.Uo4iHFYXcNdtdDmwBTqbOoJek1oX7MEnmWIvTu9LfS_MeqTG3lcj0N6W8fPidejclWnBY4mFvDGFQQeR', '2025-03-01T08:22:22.000Z', 9, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (11, '77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', NULL, 'dbx3.k1.ErDuGsiQq-NBhjc5IoB5EtB8xERrvAa_frhllMNH9pyhFpwnfbnN0g', 'directory', 0, NULL, 'complete', NULL, '2025-03-01T08:23:23.000Z', '2025-03-01T08:23:23.000Z', '5ac4f7a7fe8b8fb95c2b1f20177c8d3ed2a6dc3578d84ab34238696a71797f72', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (12, '77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', 11, 'dbx3.k1.74m7vTOE-GMLeHNOXWyQW8n2jHSpeke1g5C5BtHKMvdINYJoScAzaA', 'file', 20983865, 'dbx3.k1.AKL2B4onxZFPAlfgBLcyerkAoM1_0t_kjixhBOEfaNGMO7pLwkLWlxuBclOKfa9IfOVm-XxELRYcFeRPD3k8pBrM_Xj2l5y6Fvb2U93eFpP2XOhu5hhwGSpo9OX8DVKe4cLTpJTPfJq7jqbribHE10MyOFepqb8EU_j_iWRLE7Vh7Fiq5TBf0dvZPjsfCAN17q5y17IFzTrtPDEK1LbAdfmRsP7w-IiyCQyqWWxwZImpoGRn4ROLGmFgOFwJWl-QMzZwsmeD_4HBCsD_1jrdQ4SFXh7Q2mkZ3VKRR9xUgEBMQ7hIGI8xNlS7H7Z-ufOLwgYNo4-E7VRdn981JnfWenw7Q-gg91iY9JusMiKgMtxefoiIrASnc0KeBhNH0RkjRnjQJih1xtwUygKTILGH5beh8p3tNsqMk_i0pYH2Uwj4lgLokdL_y7DlM_uu6U0_szm0xDaHL3RXvLmgdtZ6xKHgkgWvbpIDRlC3cI5J_WM1xeLLBN0CB2MvVs0ACHag6yy2ePdpKgANqAkAOFEFNLvAOKRNTegnzolPM34Mh5u5jx6O1JDbsCcjNAgxLbM63N4e9oqeI3S6Ug__xoMEJBW5Ra76i2RQ00WwO4BdNOw', 'complete', NULL, '2025-03-01T08:24:24.000Z', '2025-03-01T08:25:25.000Z', 'b0c40aee4e24bf2ca6ebae0e9230d0e2eab338c752f177ad7d34884171b7f987', NULL, NULL, NULL, NULL);
INSERT INTO "files" (id, user_id, parent_id, name, type, size, content, status, source, created_at, updated_at, name_hmac, file_key, deleted_at, trash_root, original_parent_id) VALUES (13, '77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', 11, 'dbx3.k1.a14m8csLVm3EIpc-Tx_xh3lNJ3-e461UCpEeG3zrn1RdClu-lopnbEkpM0k6vg', 'file', 300, 'dbx3.k1.hzY9Ise9L2Y1rxc00Jez1oTGooH9s0v4MCDmcE8kmYCbi6YPAJyDXbiykWZWKZLfCFzXhHjoSqXNzRxD3xfEtrphLwW0uiXk2g', 'complete', NULL, '2025-03-01T08:26:26.000Z', '2025-03-01T08:26:26.000Z', 'd82ce74b652cf05bcbe9ce65e9120cbad3d8f8848b0ac46bfda12b25074132d6', NULL, NULL, NULL, NULL);

CREATE TABLE drives (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  webhook_url TEXT NOT NULL,
  chunk_size INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, chunk_probe_at TEXT, encrypt_content INTEGER NOT NULL DEFAULT 1 CHECK (encrypt_content IN (0, 1)), backup_enabled INTEGER NOT NULL DEFAULT 1 CHECK (backup_enabled IN (0, 1)));
INSERT INTO "drives" (id, name, webhook_url, chunk_size, created_at, updated_at, chunk_probe_at, encrypt_content, backup_enabled) VALUES ('15e47d497ff55ef7f4635a709ee97599ae713b2c9b8ae9f96852280f6753a79b', 'dbx3.k1.cAHueoG2KQojrf9jmlWCO4QWEzzt97Tc750TYG4-ExSjo0iInYpPi70eCl64cWOsEn_QzQ', 'dbx3.k1.TFq5X0M5zsqqr22OPa4e4Wg8hsxbfRduxLrRlV_b3fqS7QhXHVJeysMTExXzBhESWPGnEwlYte7P0-oCWVDy3OuyHE7r7Z_615tRfEtnvJQIJn-yGbBRm5Wn012AnjfLkxrQ84vhrl1KOoh7GUtossUeLo_2ULOUyeGFruC7nS7BvRkMRSAgVnR_7Ju5pQz9HEpQ2A', 52428800, '2025-03-01T08:02:02.000Z', '2025-03-01T08:04:04.000Z', '2025-03-01T08:04:04.000Z', 1, 1);
INSERT INTO "drives" (id, name, webhook_url, chunk_size, created_at, updated_at, chunk_probe_at, encrypt_content, backup_enabled) VALUES ('77058b5090f3501a4dda75f5e96b3b42c9e14a36a61b463cb6409976608791f3', 'dbx3.k1.Ybeeu6CA7OwRMSeTanzsZUQaPuqd0snY3g2BQV8hKuBUrVuwfqM3BgfI6dFJ', 'dbx3.k1.kNxtHKZ4BlRJ06P4WiE61SN9AD58jgTkEsRkOmgxiQNicebrGV5T9NAm7F0zoUpUP6S3PIVNvFQUbwbPIm9tXPuCuDyt4uYE1-VZ4brcddgdaceZSxvAbWuNFXhLUXoJLTkiCEseple42rRmOYTRYzKsgmOFFNhKr6Efzofc-dqWTn4lS9GK26wdQOVPOn4Dc7RfEw', NULL, '2025-03-01T08:03:03.000Z', '2025-03-01T08:05:05.000Z', NULL, 0, 0);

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
INSERT INTO "keyring" (id, status, kem, kdf, public_key, private_key_enc, dek_wrapped, created_at) VALUES ('k1', 'active', 'X25519MLKEM768', '{"alg":"argon2id","memory":1024,"passes":1,"parallelism":1,"salt":"HgWBdGTN8x8HY4XGyKEohQ"}', '{"x25519":"MCowBQYDK2VuAyEAllSIsA40jVp7ZYb7euTBlRk8xe1g-q7nxlvUkC7xChg","mlkem":"MIIEsjALBglghkgBZQMEBAIDggShAGiypLD7ubWIW3jDIFrgZ46qG-GSTxa5XnjRkxQmqKVTrzLmmOBXP2wLWwsGvfxkXhxyU-2hxzCQbOGslIWRzGsnRt-olQaQtONhPV45ze3ZTg1HAQt6YCFahjRSiSOQNf26bvqQlDjcUX5mjziKvH5wmV96I5ulSmwyXbD8RcgjlOSLSEQnuWSwafmQhRzZeRgTbGeDbj1MiBT3JWPLwQSbx4q2ipkrTkJpS773WGOzxsyAUTxRCBcznjAXt0z8o6t0svfSvFZGcF9MOMRMHigcnsXJCv_XtZ0EG6zlXXMchfiaL87lfUXXfIzVFNXMjAbxq70qDVEYFnwRPvITT9LKoNuoQ9LFUm0ojR_bK3d2UwGwOE0UxCcBMuPKKUVhTB_ns1IaUigleZ-0LzKTg__6ZgfIx_9EAyfwUwQgOUzZc145rxTwcQfol-_lTToLUHfgYPcQYlBSuK7QwTgMOXq7ukeqEcQah6q5NuyFAsDxxcA5Dp3lwW20YQtMwGyWpnfgiShcW28Ud6REMMS3Ch3RVWCaG7k7fQrRO8KHhDCJB3dhjVkLi5eTRaDKfy4KnLM6bog6JIXwG6KKCkB4EEm7X_N7ECrKSKk1mKQYYJg0ZKbiZWK5A5M6r1lFqu7Ac02TPZy1TBZIBC26wNxLRQGwx9LnianUIYRoqS6ZnntccZ1See5Dv365wAcsOfpbmCkZeLWcaiqgsLtym4YUJmtUOGwztck5IE4GDYi6Cx03gqH7mrgQA8EDOdEHEwRoe9s3lHvQKfpIcW5jbFS0oaTwN_wrbjtasz9pbB12gPE0UxQwKUk5pfI3pzj6DytlSCqWKEHqfKuSct2mnjyknthnmMPzIiPELfL6AT2HofJGuZGVxg1DheUjfqtoIuBiHrP5i912vYBYFgjCj4olP2EGyQBMR7vpxPrjayQ2xzyHM7iSNHqWrblZN90wQbLheoqbb1MZfeBBz8rrKld6Z085fIeGT2-KzkUhBmYFvE21Q3AURVixyW9Ig4XCh_zysIZpA5csVOBgK81AXKMDphmcYoqBvAlmX40KJbP0QVhlySyWL5t2exAhk_E6QwGDNBO5IyYMlmzZWTobE66afL8smp8rb01Vm0thmXroiTzikNCSd4W2nb8ywnHMBtZcIt60gODSSLpzhcfFlnNbQ-hVoaUEGbhxAe04xUimzVT8G4wlJicXc7m6cxYMgXdLMDfbadQUCiHhIW10KYVgHXg8ys6ppAuGrAVpXBZJTg9rmh2bCSdhuOWVPp-whiHnt3kWmdGYEYCSbvCsWippT1M3jQl5L_aigy8FET1FmxvAhTcSZmK4krHVOBT8TXXZZ97VRF5EhzhJm0ajVPL0m6RMcuasItxyaTEQSM6obj62fFXDerZoRPZAqTvrRoanibb8IzHGt_X0TFPRAkqJm1yoAxunylQxSoNiCW3caLSyNSAhqkt2ihjLRi7LxHp3Q-OiuwC7Myt4ojJSaEJVCWx4LdO5bsFxGyWhqpxyD_tGaM2Ri58rBMZAvrlaxYtsDRZEhgoCXct9floT2KVJTtmqeKzynOqd8ZW8e_A1ZZvJ"}', '0U4B47XvcL2p30p9u29g8L9QlPjNJrvWdN6Q3z53Q2dZ8qQPDuiZPzqfHWmR6ehhgYY9RhL6fzR_l5VpmXGwC8hnt76iWkXK2yOyQAQNijH2aLTWtlkkGzOf1J2fUgtyFb9k04g2jHh4jUCJDz7YUlwzZS2-Chu-Ow_ONuNFeHYFbTDwLW6TUHCKA8jhawEv7wThg5zx-AMlIedO6I6ekwJbBxqpCGgu-eNcURgSleyOsJkWCG1hloq4VjVqSH2mPHMnER0phGYace1HNS2zK03WeSnQ2Pn2_S4aHOnrV3stoDHuYWrl', 'DsW3bHxvHkHdE8E1BmR2XPbM5FRota3KMleHklGnJR2FYjRiBlm5e6rZ7NoiZji9jZrQ8n1Y0s4SVt9hbk52QVODlCAmbyKvL32Ot_16yJ5qkGCviF4Z94UId4aYXsOYMp_pMll2AQ32gPNQKKRb3dnwUVAUEHh5zxOo178U-TAj9uKwvUsbBO8d556K-5qi4xA7C2RIz7I1zm2kaimpcXzgvCE2kJqYtGjfiAaTqH0JmapKRCWY1iW_p-Ki1TSLBFGawVP9KDC9u042lkRRV9n2lw-b6nD3oBHwTVkBSxvEtYmlooHCbxWp95FQtJ8leTauAuZYdAueqt6miwAExf_skZZW_jkhGRg0hMmhH3AoEJMaYtTVehqfmpgxiIfYhKtCA95fvImcflW1A_ZUudtKvWg3Enw1KIMTp9CFuSX5jxnkS_2RZRwFWszH57T4ZHb40paY2wsNPCwZtU1E1B03cLFrLGjRfCzn6MBPALtYk9UeCe3qS2JHYktFzNuyAPULtbKFhGHzWGZRz7fadtntQkaB2qdHirBWkT2cibEGqich7GrVNCWOmHb1O_IUfrCifypdSYcs_5WeJkDfUJGkrlvL_v6kUl_ttlaIXrcphe90HGZvZsqA-eksHiQ7WzWUoPnrNVz6L5-ryPGRS2sR5WBAr2R7h1k72AqHAnjCIy3t61oeDUbIslahjzMR-3MrrnDhkrTp0k8phi6V-DuogZOXZ-iK07_uwfRPkfEdA9qs8n-qbqxz3dOk6W4ELfVLDXL6kxEykA9h6Y1MLEZ45OsrJmBvAeG0TZLVbAKq1_2ScsrasJmoF0UOqPNiLROPHmXhM2nH9pM15JPwEaakVL9zlJFOU_WawtmGvmMsNjzkK1bL9hS5Slhcr3lCeAGb70rBj0p1l2x1BDaVg2IfCG61LVi1sH5oJ8EKbEbuOnPNy2HhIEGtoZznhjc75v3qUvomwiP6kPqDThiDJ-fDQmpY98vFlAwiSsZeDsSdoPmnSASiM04PeabzI4ZYRTRaQ0O2uZBlNk4JvrWhBc7JvE3yN8dsuzg33TBErOsTi-GdzvG_mIsa6NjuMhqNSFSFNG6LAjcReViELdeLlFjiVJIK3ci0NHxKdlYIc98zUzd4hGAI_11Ebicur4XEeLvEYUzgBlNGI5ze8ivQwuca_oaYUltI2LZmbfjVMq0SlWtLOj3cJ1K3SJcq2Wv6IudHODF_QLt5S_SrczfmATVAaRdl6glPz9n20bcG_VBiBY-orYzbvcJN21qzra3R_MWOYTnjo5Lc2GiEg653TBpzGvQApWil9VzEKXR3hijEoLtSuHBfKIkKY8Verlq5fKY4Z42P759tNC9LSJBCJBaSedRxyzSNu6mw1k0IffKRzY5CgpMCRi1L94RnTm7ILLmMzC3IPYK66t6CAisFU6cIotlLT9So-3eu4PyO7r43oLqd6gLc5bNqnpnsa6F9nSVUSXVEu7O-nFm8HTKWtIkp7e9h0F6TAAYQMLWSzzH0_0bKxekB_fM9CY6NWSPp9xqRyqQatLWnT_40fSHg7esDRYbD5bJVh-eCVg', '2025-03-01T08:01:01.000Z');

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
INSERT INTO "settings" (key, value) VALUES ('passkeys.userId', '"531xVHreKsVoihHblsA10RW2OSJikbnabfCQS-_X8wk"');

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
INSERT INTO "passkeys" (id, public_key, counter, transports, name, aaguid, backed_up, created_at, last_used_at) VALUES ('KRF8NvUT0dMcU-5uKe_oXA', 'pQECAyYgASFYIHIizxL6-qLwlwESz7Zi_Ep64tLC_b69Kbv1Lq35oofxIlgg695KY7kWFJlCtXl-oFLLI3Xrz7yFpyitm-qNnu9r99E', 0, '["internal","hybrid"]', 'Téléphone 📱', '00000000-0000-0000-0000-000000000000', 1, '2025-03-01T08:28:28.000Z', NULL);

CREATE INDEX files_by_parent ON files (user_id, parent_id);
CREATE UNIQUE INDEX keyring_single_active ON keyring (status) WHERE status = 'active';
CREATE UNIQUE INDEX files_unique_name_hmac ON files (user_id, ifnull(parent_id, 0), name_hmac) WHERE deleted_at IS NULL;
CREATE INDEX files_in_trash ON files (user_id, trash_root) WHERE deleted_at IS NOT NULL;
CREATE INDEX backups_by_drive ON backups (drive_id, created_at);
CREATE INDEX integrity_by_drive ON integrity_reports (drive_id, id);
PRAGMA user_version = 8;
