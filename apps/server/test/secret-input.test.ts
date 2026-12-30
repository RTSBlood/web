import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.ts';
import { keyStatus, newMasterKeyText, rotateMasterKey } from '../src/crypto/key-admin.ts';
import { resolveMasterKey } from '../src/crypto/master-key.ts';
import { openDatabase } from '../src/db.ts';
import { restoreCommand } from '../src/restore-command.ts';
import { readSecret, readWebhookArgument } from '../src/secret-input.ts';
import { FakeDiscord } from './fake-discord.ts';
import { MASTER_KEY, PASSWORD, TEST_KDF, WEBHOOK_ID, WEBHOOK_TOKEN, WEBHOOK_URL, testConfig, testKeys } from './helpers.ts';

const NEW_KEY = 'nouvelle-cle-maitresse-de-test-0123456789-abc';

describe('secrets lus dans un fichier ou sur l’entrée standard', () => {
  const dirs: string[] = [];
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
  const newDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'disbox-secrets-'));
    dirs.push(dir);
    return dir;
  };
  const secretFile = (content: string): string => {
    const path = join(newDir(), 'secret.txt');
    writeFileSync(path, content);
    return path;
  };
  const stdin = (content: string): Readable => Readable.from([content]);

  it('retire seulement la fin de ligne, et n’accepte qu’une ligne', async () => {
    assert.equal(await readSecret(secretFile('  avec espaces  \r\n'), 'essai'), '  avec espaces  ');
    assert.equal(await readSecret(secretFile('\ufeffsans fin de ligne'), 'essai'), 'sans fin de ligne');
    assert.equal(await readSecret('-', 'essai', stdin('première\nseconde\n')), 'première');
    await assert.rejects(readSecret(secretFile('une\ndeux\n'), 'essai'), /une seule ligne/);
    await assert.rejects(readSecret(join(newDir(), 'absent.txt'), 'essai'), /essai/);
    const error = await readSecret(secretFile('confidentiel\nsuite'), 'essai').catch((reason: unknown) => reason);
    assert.ok(!String(error).includes('confidentiel'), 'jamais le contenu dans le message');
  });

  it('cherche un chemin relatif depuis le dossier où la commande npm a été lancée', async () => {
    const path = secretFile('valeur\n');
    const previous = process.env.INIT_CWD;
    process.env.INIT_CWD = dirname(path);
    try {
      assert.equal(await readSecret('secret.txt', 'essai'), 'valeur');
      assert.equal(await readSecret(path, 'essai'), 'valeur');
    } finally {
      if (previous === undefined) {
        delete process.env.INIT_CWD;
      } else {
        process.env.INIT_CWD = previous;
      }
    }
  });

  it('lit le mot de passe de l’interface dans DISBOX_PASSWORD_FILE', () => {
    const base = (): NodeJS.ProcessEnv => ({ DISBOX_DATA_DIR: newDir() });
    const file = secretFile(`${PASSWORD}\n`);
    const config = loadConfig({ ...base(), DISBOX_PASSWORD_FILE: file });
    assert.equal(config.password, PASSWORD);
    assert.deepEqual(config.warnings, []);

    const both = loadConfig({ ...base(), DISBOX_PASSWORD: 'autre-mot-de-passe', DISBOX_PASSWORD_FILE: file });
    assert.equal(both.password, 'autre-mot-de-passe', 'la variable l’emporte');
    assert.match(both.warnings.join('\n'), /DISBOX_PASSWORD et DISBOX_PASSWORD_FILE/);

    const problemsOf = (env: NodeJS.ProcessEnv): readonly string[] => {
      try {
        loadConfig(env);
        return [];
      } catch (error) {
        assert.ok(error instanceof ConfigError);
        return error.problems;
      }
    };
    const [missing, ...others] = problemsOf({ ...base(), DISBOX_PASSWORD_FILE: join(newDir(), 'absent.txt') });
    assert.match(missing ?? '', /DISBOX_PASSWORD_FILE/);
    assert.deepEqual(others, [], 'une seule explication');
    assert.match(problemsOf(base()).join('\n'), /DISBOX_PASSWORD est obligatoire/);
  });

  it('applique la même règle à la clé maîtresse : la variable l’emporte sur le fichier, avec un avertissement', () => {
    const file = secretFile(NEW_KEY);
    const resolved = resolveMasterKey({ env: { DISBOX_MASTER_KEY: MASTER_KEY, DISBOX_MASTER_KEY_FILE: file }, dataDir: newDir(), keyringExists: true });
    assert.equal(resolved.secret.toString(), MASTER_KEY);
    assert.match(resolved.warnings.join('\n'), /DISBOX_MASTER_KEY et DISBOX_MASTER_KEY_FILE/);
    assert.deepEqual(resolveMasterKey({ env: { DISBOX_MASTER_KEY_FILE: file }, dataDir: newDir(), keyringExists: true }).warnings, []);
  });

  it('prend l’URL du webhook en argument, dans un fichier ou sur l’entrée standard, une seule fois', async () => {
    const file = secretFile(`${WEBHOOK_URL}\n`);
    assert.equal(await readWebhookArgument([WEBHOOK_URL, '--confirm']), WEBHOOK_URL);
    assert.equal(await readWebhookArgument(['--confirm', `--webhook-file=${file}`]), WEBHOOK_URL);
    assert.equal(await readWebhookArgument(['--webhook-file=-'], stdin(`${WEBHOOK_URL}\n`)), WEBHOOK_URL);
    assert.equal(await readWebhookArgument(['--confirm']), '');
    await assert.rejects(readWebhookArgument([WEBHOOK_URL, `--webhook-file=${file}`]), /une seule fois/);
  });

  it('sert à la commande de restauration', async () => {
    const discord = new FakeDiscord(WEBHOOK_ID, WEBHOOK_TOKEN);
    const dir = newDir();
    const run = (args: string[], input?: Readable) =>
      restoreCommand({
        args,
        env: { DISBOX_MASTER_KEY: MASTER_KEY },
        config: testConfig({ dataDir: dir, databasePath: join(dir, 'disbox.db') }),
        fetch: discord.fetch,
        log: () => undefined,
        ...(input ? { stdin: input } : {}),
      });
    // Le webhook est bien reconnu : la recherche de sa dernière sauvegarde commence.
    await assert.rejects(run([`--webhook-file=${secretFile(WEBHOOK_URL)}`]), /Aucune sauvegarde trouvée/);
    await assert.rejects(run(['--webhook-file=-'], stdin(WEBHOOK_URL)), /Aucune sauvegarde trouvée/);
    await assert.rejects(run(['--webhook-file=-'], stdin('pas une URL')), /Usage/);
  });

  it('lit la nouvelle clé maîtresse dans un fichier, sur l’entrée standard ou dans une variable, une seule fois', async () => {
    const dir = newDir();
    const { db } = openDatabase(join(dir, 'disbox.db'), { keys: testKeys() });
    const env = { DISBOX_MASTER_KEY: MASTER_KEY };
    const file = secretFile(`${NEW_KEY}\n`);
    try {
      assert.equal(await newMasterKeyText([`--new-key-file=${file}`], env), NEW_KEY);
      assert.equal(await newMasterKeyText(['--new-key-file=-'], env, stdin(`${NEW_KEY}\n`)), NEW_KEY);
      assert.equal(await newMasterKeyText([], { ...env, DISBOX_NEW_MASTER_KEY: NEW_KEY }), NEW_KEY);
      await assert.rejects(newMasterKeyText([`--new-key-file=${file}`], { ...env, DISBOX_NEW_MASTER_KEY: NEW_KEY }), /une seule fois/);
      await assert.rejects(newMasterKeyText([], env), /--new-key-file[\s\S]*DISBOX_NEW_MASTER_KEY/);
      rotateMasterKey(db, env, dir, { newKey: await newMasterKeyText([`--new-key-file=${file}`], env), kdf: TEST_KDF });
      assert.equal(keyStatus(db, { DISBOX_MASTER_KEY: NEW_KEY }, dir).unlocks, true);
    } finally {
      db.close();
    }
  });
});
