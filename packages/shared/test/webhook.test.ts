import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { driveIdFor, legacyWebhookUrl, parseWebhookUrl, redactWebhookUrl } from '../src/webhook.ts';

const ID = '123456789012345678';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcdefghijklmnopqrstuvwxyzABCD';
const CANONICAL = `https://discord.com/api/webhooks/${ID}/${TOKEN}`;

describe('parseWebhookUrl', () => {
  it('accepte la forme canonique', () => {
    assert.deepEqual(parseWebhookUrl(CANONICAL), { id: ID, token: TOKEN, url: CANONICAL });
  });

  it("normalise l'ancien domaine, ptb/canary, le chemin versionné et les espaces", () => {
    for (const input of [
      `https://discordapp.com/api/webhooks/${ID}/${TOKEN}`,
      `https://ptb.discord.com/api/webhooks/${ID}/${TOKEN}`,
      `https://canary.discord.com/api/v10/webhooks/${ID}/${TOKEN}/`,
      `  ${CANONICAL}?wait=true  `,
    ]) {
      assert.equal(parseWebhookUrl(input)?.url, CANONICAL, input);
    }
  });

  it('refuse les URL qui ne sont pas des webhooks Discord', () => {
    for (const input of [
      '',
      'pas une url',
      `http://discord.com/api/webhooks/${ID}/${TOKEN}`,
      `https://evil.example/api/webhooks/${ID}/${TOKEN}`,
      `https://discord.com/api/webhooks/${ID}`,
      `https://discord.com/api/webhooks/12345/${TOKEN}`,
      `https://discord.com/api/webhooks/${ID}/court`,
      `https://discord.com/api/webhooks/${ID}/${TOKEN}/messages/1`,
    ]) {
      assert.equal(parseWebhookUrl(input), null, input);
    }
  });
});

describe('identifiants de disque', () => {
  it("calcule le SHA-256 de l'URL, comme le user_id de Disbox d'origine", async () => {
    const expected = createHash('sha256').update(CANONICAL).digest('hex');
    assert.equal(await driveIdFor(CANONICAL), expected);
  });

  it("donne l'URL équivalente sur l'ancien domaine", () => {
    const webhook = parseWebhookUrl(CANONICAL);
    assert.ok(webhook);
    assert.equal(legacyWebhookUrl(webhook), `https://discordapp.com/api/webhooks/${ID}/${TOKEN}`);
  });

  it('masque le jeton dans les journaux', () => {
    assert.equal(
      redactWebhookUrl(`échec sur ${CANONICAL}/messages/42`),
      `échec sur https://discord.com/api/webhooks/${ID}/***/messages/42`,
    );
  });
});
