import { useEffect, useRef, useState } from 'react';
import type { DriveSummary, MasterKeySource, ServerConfig } from '@disbox/shared';
import { errorMessage } from '../api.ts';
import { formatBytes, formatDate } from '../lib/format.ts';
import {
  UPLOAD_CONCURRENCY_CHOICES,
  readDownloadMode,
  readFolderDownloadMode,
  readUploadConcurrency,
  writeDownloadMode,
  writeFolderDownloadMode,
  writeUploadConcurrency,
  type DownloadMode,
  type FolderDownloadMode,
} from '../lib/storage.ts';
import { canRecreateFolders } from '../transfers/folder-download.ts';
import { applyThemePreference, readThemePreference, useSystemScheme, type ThemePreference } from '../lib/theme.ts';
import { canSaveWithPicker } from '../transfers/download.ts';
import { BackupSettings } from './BackupSettings.tsx';
import { IntegritySettings } from './IntegritySettings.tsx';
import { MigrationBackups } from './MigrationBackups.tsx';
import { PasskeySettings } from './PasskeySettings.tsx';
import { SessionSettings } from './SessionSettings.tsx';
import { Modal } from './Modal.tsx';
import { TextField, useField } from './TextField.tsx';

const KEY_SOURCES: Record<MasterKeySource, string> = {
  env: 'variable DISBOX_MASTER_KEY',
  file: 'fichier DISBOX_MASTER_KEY_FILE',
  'data-dir': 'fichier master-key du dossier de données',
  generated: 'fichier master-key du dossier de données',
};

interface SettingsDialogProps {
  readonly drive: DriveSummary;
  readonly config: ServerConfig;
  readonly version: string;
  readonly onRenameDrive: (name: string) => Promise<void>;
  readonly onRedetectChunkSize: () => Promise<void>;
  readonly onEncryptContentChange: (encrypt: boolean) => Promise<void>;
  readonly onBackupEnabledChange: (enabled: boolean) => Promise<void>;
  /** Volume des fichiers du disque (vérification approfondie). */
  readonly driveBytes: number;
  readonly onOpenFolder: (folderId: number | null) => void;
  readonly onIntegrityFinished: () => void;
  readonly onPurgesResumed: () => void;
  readonly onAddDrive: () => void;
  readonly onRemoveDrive: () => void;
  /** Relit la configuration du serveur : elle a pu changer depuis l'ouverture de la page. */
  readonly onRefreshConfig: () => void;
  /** Toutes les sessions viennent d'être fermées, celle-ci comprise. */
  readonly onSignedOut: () => void;
  readonly onClose: () => void;
}

export function SettingsDialog(props: SettingsDialogProps) {
  const { drive, config, onRefreshConfig } = props;
  useEffect(onRefreshConfig, [onRefreshConfig]);
  const [concurrency, setConcurrency] = useState(readUploadConcurrency);
  const [folderMode, setFolderMode] = useState<FolderDownloadMode>(readFolderDownloadMode);
  const chooseFolderMode = (value: FolderDownloadMode): void => {
    setFolderMode(value);
    writeFolderDownloadMode(value);
  };
  const [encrypting, setEncrypting] = useState(false);
  const systemScheme = useSystemScheme();
  const [theme, setTheme] = useState<ThemePreference>(readThemePreference);
  const [downloadMode, setDownloadMode] = useState<DownloadMode>(readDownloadMode);
  const [message, setMessage] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const name = useField(
    drive.name,
    (value) => (value.trim() === '' ? 'Donnez un nom à ce disque.' : value.trim().length > 100 ? '100 caractères au maximum.' : null),
    nameRef,
  );

  const chooseTheme = (value: ThemePreference): void => {
    setTheme(value);
    applyThemePreference(value);
  };
  const chooseDownloadMode = (value: DownloadMode): void => {
    setDownloadMode(value);
    writeDownloadMode(value);
  };

  const themes: { value: ThemePreference; label: string }[] = [
    { value: 'system', label: `Système (actuellement ${systemScheme === 'dark' ? 'sombre' : 'clair'})` },
    { value: 'light', label: 'Clair' },
    { value: 'dark', label: 'Sombre' },
  ];

  return (
    <Modal title="Paramètres" onClose={props.onClose} lightDismiss wide>
      {(close) => (
        <div className="modal-body settings">
          {config.warnings.length > 0 && (
            <section aria-labelledby="settings-warnings">
              <h2 id="settings-warnings">Configuration à revoir</h2>
              <ul className="notice settings-warnings">
                {config.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </section>
          )}

          <fieldset>
            <legend>Thème</legend>
            {themes.map((option) => (
              <label key={option.value} className="choice">
                <input
                  type="radio"
                  name="theme"
                  value={option.value}
                  checked={theme === option.value}
                  onChange={() => chooseTheme(option.value)}
                />
                {option.label}
              </label>
            ))}
          </fieldset>

          <fieldset>
            <legend>Téléchargements</legend>
            <label className="choice">
              <input type="radio" name="download-mode" value="auto" checked={downloadMode === 'auto'} onChange={() => chooseDownloadMode('auto')} />
              <span>
                Automatique
                <span className="choice-hint">
                  {canSaveWithPicker()
                    ? 'Lecture directe depuis Discord quand c’est possible, sinon via votre serveur, avec suivi dans Disbox.'
                    : 'Ce navigateur ne permet pas l’écriture directe : le téléchargement passe par votre serveur.'}
                </span>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="download-mode" value="server" checked={downloadMode === 'server'} onChange={() => chooseDownloadMode('server')} />
              <span>
                Toujours via le serveur
                <span className="choice-hint">Le gestionnaire de téléchargements du navigateur prend le relais. Fonctionne partout.</span>
              </span>
            </label>
          </fieldset>

          <fieldset>
            <legend>Téléchargement de dossiers</legend>
            <label className="choice">
              <input type="radio" name="folder-mode" value="auto" checked={folderMode === 'auto'} onChange={() => chooseFolderMode('auto')} />
              <span>
                Automatique
                <span className="choice-hint">
                  {canRecreateFolders()
                    ? 'Recrée les dossiers sur votre ordinateur (voir ci-dessous pour le choix du dossier).'
                    : 'Ce navigateur ne sait pas recréer des dossiers : archive ZIP.'}
                </span>
              </span>
            </label>
            <label className="choice">
              <input
                type="radio"
                name="folder-mode"
                value="folders"
                checked={folderMode === 'folders'}
                disabled={!canRecreateFolders()}
                onChange={() => chooseFolderMode('folders')}
              />
              <span>
                Recréer les dossiers
                <span className="choice-hint">
                  Chrome et Edge : reprise possible, les fichiers déjà complets sont ignorés. Choisissez un sous-dossier :
                  Chrome refuse «&nbsp;Téléchargements&nbsp;», le Bureau ou votre dossier personnel eux-mêmes.
                </span>
              </span>
            </label>
            <label className="choice">
              <input type="radio" name="folder-mode" value="zip" checked={folderMode === 'zip'} onChange={() => chooseFolderMode('zip')} />
              <span>
                Archive ZIP
                <span className="choice-hint">Tous les navigateurs : le ZIP est écrit au fur et à mesure, sans reprise possible.</span>
              </span>
            </label>
          </fieldset>

          <fieldset>
            <legend>Envois</legend>
            <label className="field-inline" htmlFor="upload-concurrency">
              Envois simultanés
              <select
                id="upload-concurrency"
                value={concurrency}
                aria-describedby="upload-concurrency-hint"
                onChange={(event) => {
                  const value = Number(event.target.value);
                  setConcurrency(value);
                  writeUploadConcurrency(value);
                }}
              >
                {UPLOAD_CONCURRENCY_CHOICES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <p id="upload-concurrency-hint" className="choice-hint">
              Morceaux envoyés en même temps (au plus 256 Mio en mémoire). Baissez si votre connexion sature.
            </p>
          </fieldset>

          <section aria-labelledby="settings-drive">
            <h2 id="settings-drive">Ce disque</h2>
            <form
              className="inline-form"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (!name.check()) {
                  return;
                }
                props
                  .onRenameDrive(name.value.trim())
                  .then(() => setMessage('Nom du disque enregistré.'))
                  .catch((error: unknown) => name.fail(errorMessage(error)));
              }}
            >
              <TextField label="Nom du disque" name="drive-name" maxLength={100} autoComplete="off" error={name.error} inputRef={nameRef} {...name.props} />
              <button type="submit" className="button">
                Renommer
              </button>
            </form>
            <p>
              Taille des morceaux : <strong>{drive.chunkSize === null ? 'à détecter' : formatBytes(drive.chunkSize)}</strong>
              {drive.chunkSize === null
                ? ` — le prochain envoi part de 20 Mio et monte jusqu’à ${config.chunkCeilingMib} Mio tant que Discord accepte.`
                : drive.chunkProbedAt === null
                  ? ' — la détection se poursuivra au prochain envoi.'
                  : ` (détectée le ${formatDate(drive.chunkProbedAt)}).`}
              {config.chunkMode === 'fixed' && ` Plafond fixé sur le serveur : ${config.chunkCeilingMib} Mio.`}
            </p>
            <button
              type="button"
              className="button"
              onClick={() => {
                props
                  .onRedetectChunkSize()
                  .then(() => setMessage('La taille des morceaux sera redétectée au prochain envoi.'))
                  .catch((error: unknown) => setMessage(errorMessage(error)));
              }}
            >
              Redétecter
            </button>
            <label className="choice">
              <input
                type="checkbox"
                checked={drive.encryptContent}
                disabled={encrypting}
                aria-describedby="encrypt-content-hint"
                onChange={(event) => {
                  const value = event.target.checked;
                  setEncrypting(true);
                  props
                    .onEncryptContentChange(value)
                    .then(() => setMessage(value ? 'Les nouveaux fichiers seront chiffrés.' : 'Les nouveaux fichiers seront envoyés en clair.'))
                    .catch((error: unknown) => setMessage(errorMessage(error)))
                    .finally(() => setEncrypting(false));
                }}
              />
              <span>
                Chiffrer les nouveaux fichiers
                <span id="encrypt-content-hint" className="choice-hint">
                  Le contenu est chiffré dans votre navigateur avant d’arriver sur Discord. Les fichiers déjà envoyés restent
                  lisibles tels quels. Sans la base et sa clé maîtresse, les fichiers chiffrés sont irrécupérables.
                </span>
              </span>
            </label>
            <div className="settings-actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  close();
                  props.onAddDrive();
                }}
              >
                Ajouter un autre disque
              </button>
              <button
                type="button"
                className="button danger-outline"
                onClick={() => {
                  close();
                  props.onRemoveDrive();
                }}
              >
                Retirer ce disque…
              </button>
            </div>
          </section>

          <BackupSettings
            drive={drive}
            onBackupEnabledChange={props.onBackupEnabledChange}
            onPurgesResumed={props.onPurgesResumed}
            onMessage={setMessage}
          />

          <IntegritySettings
            driveId={drive.id}
            driveBytes={props.driveBytes}
            onFinished={props.onIntegrityFinished}
            onOpenFolder={(folderId) => {
              close();
              props.onOpenFolder(folderId);
            }}
          />

          <PasskeySettings onMessage={setMessage} onChanged={onRefreshConfig} />

          <SessionSettings onMessage={setMessage} onSignedOut={props.onSignedOut} />

          <MigrationBackups onMessage={setMessage} />

          <p role="status" className="settings-status">
            {message}
          </p>

          <section aria-labelledby="settings-about">
            <h2 id="settings-about">À propos</h2>
            <p>
              Disbox {props.version}, version auto-hébergée. Vos fichiers sont stockés en morceaux dans un salon Discord ;
              seules leurs métadonnées restent sur votre serveur.
            </p>
            <p>
              Base chiffrée, schéma {config.schema}, clé {config.encryption.keyId}
              {config.encryption.keySource && ` (clé maîtresse : ${KEY_SOURCES[config.encryption.keySource]})`}.
            </p>
          </section>

          <div className="modal-actions">
            <button type="button" className="button primary" onClick={close} autoFocus>
              Fermer
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
