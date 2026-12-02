import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseService } from '../database/database.service';
import { PatchBackupSettingsDto } from './dto/patch-backup-settings.dto';

const runFile = promisify(execFile);

const BACKUP_FILE = /^citysquare-(\d{8})-(\d{6})\.dump$/;
const SETTINGS_KEY = 'backup.settings';
const LAST_RUN_KEY = 'backup.last_run';
const LAST_AUTO_KEY = 'backup.last_auto_run';

export interface BackupSettings {
  autoEnabled: boolean;
  autoTime: string;
  retention: number;
  cloudEnabled: boolean;
  cloudPath: string | null;
}

export interface BackupItem {
  name: string;
  location: 'local' | 'cloud' | 'found';
  folder: string;
  sizeBytes: number;
  createdAt: string;
}

export interface BackupRunInfo {
  at: string;
  ok: boolean;
  name: string | null;
  errors: string[];
}

const DEFAULT_SETTINGS: BackupSettings = {
  autoEnabled: false,
  autoTime: '21:00',
  retention: 14,
  cloudEnabled: false,
  cloudPath: null,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function backupStorageDir(): string {
  const configured = (process.env.BACKUP_DIR || '').trim();
  return configured.length > 0 ? resolve(configured) : resolve(process.cwd(), 'backups');
}

@Injectable()
export class BackupsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BackupsService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private autoChecking = false;
  private resolvedPgDump: string | null | undefined;
  private resolvedPgRestore: string | null | undefined;

  constructor(private readonly db: DatabaseService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.autoTick(), 60_000);
    this.timer.unref?.();
    const kickoff = setTimeout(() => void this.autoTick(), 15_000);
    kickoff.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async overview(query?: string) {
    const settings = await this.settings();
    const localDir = this.localDir();
    const cloudDir = settings.cloudEnabled ? settings.cloudPath : null;
    const items: BackupItem[] = [
      ...this.listFolder(localDir, 'local'),
      ...(cloudDir ? this.listFolder(cloudDir, 'cloud') : []),
    ];
    const q = (query || '').trim().toLowerCase();
    const backups = (q
      ? items.filter(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            item.location.includes(q) ||
            item.folder.toLowerCase().includes(q),
        )
      : items
    ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      settings,
      localDir,
      cloudDir,
      backups,
      lastRun: await this.lastRun(LAST_RUN_KEY),
      lastAuto: await this.lastRun(LAST_AUTO_KEY),
      pgDumpAvailable: this.pgDump() !== null,
      pgRestoreAvailable: this.pgRestore() !== null,
    };
  }

  async create(cloud: boolean) {
    if (this.running) {
      throw new ConflictException('A backup is already running');
    }
    const settings = await this.settings();
    const errors: string[] = [];
    const localDir = this.localDir();
    mkdirSync(localDir, { recursive: true });
    const file = this.nextFilePath(localDir);
    const name = basename(file);
    this.running = true;
    try {
      await this.dump(file);
      const created = [this.fileItem(file, 'local', localDir)];
      if (cloud) {
        if (!settings.cloudEnabled || !settings.cloudPath) {
          throw new BadRequestException('Cloud backup is not configured');
        }
        try {
          mkdirSync(settings.cloudPath, { recursive: true });
          const copy = join(settings.cloudPath, name);
          copyFileSync(file, copy);
          created.push(this.fileItem(copy, 'cloud', settings.cloudPath));
        } catch (error) {
          errors.push('Cloud copy failed: ' + errorMessage(error));
        }
      }
      await this.applyRetention(
        settings.retention,
        settings.cloudEnabled ? settings.cloudPath : null,
      );
      const lastRun: BackupRunInfo = {
        at: new Date().toISOString(),
        ok: true,
        name,
        errors,
      };
      await this.writeSetting(LAST_RUN_KEY, lastRun);
      return { ok: true, backups: created, errors, lastRun };
    } catch (error) {
      const lastRun: BackupRunInfo = {
        at: new Date().toISOString(),
        ok: false,
        name: null,
        errors: [errorMessage(error)],
      };
      await this.writeSetting(LAST_RUN_KEY, lastRun).catch(() => undefined);
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Backup failed: ' + errorMessage(error));
    } finally {
      this.running = false;
    }
  }

  async patchSettings(dto: PatchBackupSettingsDto) {
    const current = await this.settings();
    const next: BackupSettings = { ...current };
    if (dto.autoEnabled !== undefined) next.autoEnabled = dto.autoEnabled;
    if (dto.autoTime !== undefined) next.autoTime = dto.autoTime;
    if (dto.retention !== undefined) next.retention = dto.retention;
    if (dto.cloudEnabled !== undefined) next.cloudEnabled = dto.cloudEnabled;
    if (dto.cloudPath !== undefined) {
      const trimmed = dto.cloudPath === null ? '' : dto.cloudPath.trim();
      next.cloudPath = trimmed.length > 0 ? resolve(trimmed) : null;
    }
    if (next.cloudEnabled && !next.cloudPath) {
      throw new BadRequestException('Choose a cloud folder, or turn off cloud backup');
    }
    await this.writeSetting(SETTINGS_KEY, next);
    return { ok: true, settings: next };
  }

  folders() {
    type Root = { path: string; label: string; kind: 'onedrive' | 'cloud' };
    const home = homedir();
    const roots: Root[] = [];
    const seen = new Set<string>();
    const addRoot = (path: string | undefined, label: string, kind: 'onedrive' | 'cloud') => {
      if (!path) return;
      const full = resolve(path);
      if (!existsSync(full)) return;
      const key = full.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      roots.push({ path: full, label, kind });
    };
    addRoot(process.env.OneDrive, 'OneDrive', 'onedrive');
    addRoot(process.env.OneDriveCommercial, 'OneDrive (work)', 'onedrive');
    addRoot(process.env.OneDriveConsumer, 'OneDrive (personal)', 'onedrive');
    try {
      for (const entry of readdirSync(home, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = join(home, entry.name);
        if (/^onedrive/i.test(entry.name)) {
          addRoot(full, entry.name, 'onedrive');
        } else if (/^(google\s*drive|googledrive)$/i.test(entry.name)) {
          addRoot(full, entry.name, 'cloud');
        } else if (/^dropbox/i.test(entry.name)) {
          addRoot(full, entry.name, 'cloud');
        } else if (/^icloud\s*drive$/i.test(entry.name)) {
          addRoot(full, entry.name, 'cloud');
        }
      }
    } catch {
      // ignore unreadable home directories
    }
    const folders: {
      path: string;
      label: string;
      kind: 'onedrive' | 'cloud';
      freeBytes: number | null;
    }[] = [];
    const folderSeen = new Set<string>();
    const addFolder = (path: string, label: string, kind: 'onedrive' | 'cloud') => {
      const key = resolve(path).toLowerCase();
      if (folderSeen.has(key)) return;
      folderSeen.add(key);
      folders.push({ path: resolve(path), label, kind, freeBytes: this.freeBytes(path) });
    };
    for (const root of roots) {
      addFolder(root.path, root.label, root.kind);
      try {
        for (const entry of readdirSync(root.path, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (!/backup/i.test(entry.name)) continue;
          addFolder(
            join(root.path, entry.name),
            root.label + ' / ' + entry.name,
            root.kind,
          );
        }
      } catch {
        // ignore unreadable cloud roots
      }
    }
    return { home, roots, folders };
  }

  async testFolder(path: string) {
    const target = resolve(path);
    try {
      mkdirSync(target, { recursive: true });
      const probe = join(target, '.citysquare-write-test');
      writeFileSync(probe, 'ok');
      unlinkSync(probe);
      return { ok: true, path: target, writable: true, freeBytes: this.freeBytes(target) };
    } catch (error) {
      return {
        ok: false,
        path: target,
        writable: false,
        freeBytes: this.freeBytes(target),
        error: errorMessage(error),
      };
    }
  }

  search(query: string) {
    const q = (query || '').trim().toLowerCase();
    const backlog: { path: string; depth: number }[] = this.searchRoots().map((path) => ({
      path,
      depth: 0,
    }));
    const seen = new Set<string>();
    const found: BackupItem[] = [];
    let scannedFolders = 0;
    while (backlog.length > 0 && scannedFolders < 2000) {
      const folder = backlog.shift();
      if (!folder) break;
      const key = folder.path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let entries;
      try {
        entries = readdirSync(folder.path, { withFileTypes: true });
      } catch {
        continue;
      }
      scannedFolders++;
      for (const entry of entries) {
        const full = join(folder.path, entry.name);
        if (entry.isDirectory()) {
          if (folder.depth >= 4 || this.skipFolder(entry.name)) continue;
          backlog.push({ path: full, depth: folder.depth + 1 });
          continue;
        }
        if (!BACKUP_FILE.test(entry.name)) continue;
        if (q && !entry.name.toLowerCase().includes(q) && !full.toLowerCase().includes(q)) {
          continue;
        }
        found.push(this.fileItem(full, 'found', folder.path));
      }
    }
    found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { query: query || '', backups: found, scannedFolders };
  }

  async delete(location: string, name: string) {
    if (location !== 'local' && location !== 'cloud') {
      throw new BadRequestException('location must be local or cloud');
    }
    if (!BACKUP_FILE.test(name)) {
      throw new BadRequestException('Not a City Square backup file');
    }
    const settings = await this.settings();
    const folder =
      location === 'local'
        ? this.localDir()
        : settings.cloudEnabled
          ? settings.cloudPath
          : null;
    if (!folder) throw new BadRequestException('Cloud backup is not configured');
    const file = join(folder, name);
    if (!existsSync(file)) throw new NotFoundException('Backup file not found');
    unlinkSync(file);
    return { ok: true };
  }

  importUpload(file: { path: string; originalname: string } | undefined) {
    if (!file || !file.path || !existsSync(file.path)) {
      throw new BadRequestException('No backup file was received');
    }
    if (!/\.dump$/i.test(basename(file.originalname || ''))) {
      try {
        unlinkSync(file.path);
      } catch {
        // ignore cleanup failure
      }
      throw new BadRequestException('Choose a City Square .dump backup file');
    }
    const localDir = this.localDir();
    mkdirSync(localDir, { recursive: true });
    const name = this.fileName(new Date());
    const target = join(localDir, name);
    if (existsSync(target)) {
      try {
        unlinkSync(file.path);
      } catch {
        // ignore cleanup failure
      }
      throw new BadRequestException('A backup with the same timestamp already exists; try again');
    }
    renameSync(file.path, target);
    return { ok: true, backup: this.fileItem(target, 'local', localDir) };
  }

  async restore(location: string, name: string) {
    if (this.running) {
      throw new ConflictException('A backup or restore is already running');
    }
    if (location !== 'local' && location !== 'cloud') {
      throw new BadRequestException('location must be local or cloud');
    }
    if (!BACKUP_FILE.test(name)) {
      throw new BadRequestException('Not a City Square backup file');
    }
    const settings = await this.settings();
    const folder =
      location === 'local'
        ? this.localDir()
        : settings.cloudEnabled
          ? settings.cloudPath
          : null;
    if (!folder) throw new BadRequestException('Cloud backup is not configured');
    const file = join(folder, name);
    if (!existsSync(file)) throw new NotFoundException('Backup file not found');
    const pgRestore = this.pgRestore();
    if (!pgRestore) {
      throw new BadRequestException(
        'pg_restore was not found. Reinstall City Square POS to restore the backup tool.',
      );
    }
    this.running = true;
    try {
      let safety: string | null = null;
      try {
        const localDir = this.localDir();
        mkdirSync(localDir, { recursive: true });
        // Never reuse the file being restored: a same-second safety dump would
        // overwrite the very backup the caller asked to load.
        const safetyPath = this.nextFilePath(localDir);
        await this.dump(safetyPath);
        safety = basename(safetyPath);
      } catch (error) {
        this.logger.warn('Safety backup before restore failed: ' + errorMessage(error));
      }
      const url = new URL(process.env.DATABASE_URL || '');
      const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
      await this.terminateConnections(database);
      const args = [
        '--clean',
        '--if-exists',
        '--no-owner',
        '--no-privileges',
        '--single-transaction',
        '-h',
        url.hostname || '127.0.0.1',
        '-p',
        url.port || '5432',
        '-U',
        decodeURIComponent(url.username || 'citysquare'),
        '-d',
        database,
        file,
      ];
      await runFile(pgRestore, args, {
        timeout: 600_000,
        windowsHide: true,
        env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) },
      });
      this.logger.log('Database restored from ' + name);
      return { ok: true, restored: name, safetyBackup: safety };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException('Restore failed: ' + errorMessage(error));
    } finally {
      this.running = false;
    }
  }

  private async settings(): Promise<BackupSettings> {
    const r = await this.db.query(`SELECT value FROM settings WHERE key = $1`, [
      SETTINGS_KEY,
    ]);
    const raw = r.rows[0]?.value;
    const value = raw && typeof raw === 'object' ? raw : {};
    const autoTime =
      typeof value.autoTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.autoTime)
        ? value.autoTime
        : DEFAULT_SETTINGS.autoTime;
    const retention =
      Number.isInteger(value.retention) && value.retention >= 1 && value.retention <= 365
        ? value.retention
        : DEFAULT_SETTINGS.retention;
    const cloudPath =
      typeof value.cloudPath === 'string' && value.cloudPath.trim().length > 0
        ? resolve(value.cloudPath.trim())
        : null;
    return {
      autoEnabled: value.autoEnabled === true,
      autoTime,
      retention,
      cloudEnabled: value.cloudEnabled === true,
      cloudPath,
    };
  }

  private async writeSetting(key: string, value: unknown) {
    await this.db.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
  }

  private async lastRun(key: string): Promise<BackupRunInfo | null> {
    try {
      const r = await this.db.query(`SELECT value FROM settings WHERE key = $1`, [key]);
      const value = r.rows[0]?.value;
      if (!value || typeof value !== 'object') return null;
      return {
        at: typeof value.at === 'string' ? value.at : new Date(0).toISOString(),
        ok: value.ok === true,
        name: typeof value.name === 'string' ? value.name : null,
        errors: Array.isArray(value.errors) ? value.errors.map(String) : [],
      };
    } catch {
      return null;
    }
  }

  private localDir(): string {
    return backupStorageDir();
  }

  private fileName(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    return (
      'citysquare-' +
      date.getFullYear() +
      pad(date.getMonth() + 1) +
      pad(date.getDate()) +
      '-' +
      pad(date.getHours()) +
      pad(date.getMinutes()) +
      pad(date.getSeconds()) +
      '.dump'
    );
  }

  private nextFilePath(folder: string): string {
    let when = Date.now();
    for (let i = 0; i < 120; i++) {
      const candidate = join(folder, this.fileName(new Date(when)));
      if (!existsSync(candidate)) return candidate;
      when += 1000;
    }
    return join(folder, this.fileName(new Date(when)));
  }

  private async dump(file: string) {
    const pgDump = this.pgDump();
    if (!pgDump) {
      throw new Error('pg_dump was not found. Reinstall City Square POS to restore the backup tool.');
    }
    const url = new URL(process.env.DATABASE_URL || '');
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    const args = [
      '-h',
      url.hostname || '127.0.0.1',
      '-p',
      url.port || '5432',
      '-U',
      decodeURIComponent(url.username || 'citysquare'),
      '-Fc',
      '-f',
      file,
      database,
    ];
    await runFile(pgDump, args, {
      timeout: 180_000,
      windowsHide: true,
      env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) },
    });
  }

  private pgDump(): string | null {
    if (this.resolvedPgDump !== undefined) return this.resolvedPgDump;
    this.resolvedPgDump = this.locateBinary('pg_dump');
    return this.resolvedPgDump;
  }

  private pgRestore(): string | null {
    if (this.resolvedPgRestore !== undefined) return this.resolvedPgRestore;
    this.resolvedPgRestore = this.locateBinary('pg_restore');
    return this.resolvedPgRestore;
  }

  private locateBinary(name: string): string | null {
    const exe = process.platform === 'win32' ? name + '.exe' : name;
    const bin = (process.env.PG_BIN || '').trim();
    if (bin) {
      const candidate = join(bin, exe);
      if (existsSync(candidate)) return candidate;
    }
    const separator = process.platform === 'win32' ? ';' : ':';
    for (const dir of (process.env.PATH || '').split(separator)) {
      if (!dir) continue;
      const candidate = join(dir, exe);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  private async terminateConnections(database: string) {
    await this.db.query(
      `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [database],
    );
  }

  private listFolder(folder: string | null, location: 'local' | 'cloud'): BackupItem[] {
    if (!folder || !existsSync(folder)) return [];
    try {
      return readdirSync(folder)
        .filter((name) => BACKUP_FILE.test(name))
        .map((name) => this.fileItem(join(folder, name), location, folder));
    } catch {
      return [];
    }
  }

  private fileItem(file: string, location: BackupItem['location'], folder: string): BackupItem {
    const stat = statSync(file);
    return {
      name: basename(file),
      location,
      folder,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
    };
  }

  private skipFolder(name: string): boolean {
    const lower = name.toLowerCase();
    return (
      lower === 'node_modules' ||
      lower === 'windows' ||
      lower === 'program files' ||
      lower === 'program files (x86)' ||
      lower === 'appdata' ||
      lower === '$recycle.bin' ||
      lower === 'system volume information' ||
      lower.startsWith('.git')
    );
  }

  private depthToRoot(path: string, backlog: unknown): number {
    void backlog;
    return path.split(/[\\/]/).length;
  }

  private searchRoots(): string[] {
    const home = homedir();
    const roots = new Set<string>();
    const add = (path: string) => {
      const full = resolve(path);
      if (existsSync(full)) roots.add(full);
    };
    add(this.localDir());
    add(home);
    add(join(home, 'Desktop'));
    add(join(home, 'Documents'));
    add(join(home, 'Downloads'));
    add(join(home, 'OneDrive'));
    return Array.from(roots);
  }

  private freeBytes(path: string): number | null {
    try {
      const stats = statfsSync(path);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      return null;
    }
  }

  private async applyRetention(retention: number, cloudDir: string | null) {
    const folders: string[] = [this.localDir()];
    if (cloudDir) folders.push(cloudDir);
    for (const folder of folders) {
      if (!folder || !existsSync(folder)) continue;
      try {
        const files = readdirSync(folder)
          .filter((name) => BACKUP_FILE.test(name))
          .map((name) => {
            const full = join(folder, name);
            return { full, modified: statSync(full).mtime.getTime() };
          })
          .sort((a, b) => b.modified - a.modified);
        for (const stale of files.slice(retention)) {
          try {
            unlinkSync(stale.full);
          } catch {
            // ignore locked files
          }
        }
      } catch {
        // ignore unreadable folders
      }
    }
  }

  private async autoTick() {
    if (this.autoChecking || this.running) return;
    this.autoChecking = true;
    try {
      const settings = await this.settings();
      if (!settings.autoEnabled) return;
      const last = await this.lastRun(LAST_AUTO_KEY);
      if (!this.due(settings.autoTime, last?.at ?? null)) return;
      await this.runAuto(settings);
    } catch (error) {
      this.logger.warn('Automatic backup check failed: ' + errorMessage(error));
    } finally {
      this.autoChecking = false;
    }
  }

  private due(time: string, lastAt: string | null): boolean {
    const [hours, minutes] = time.split(':').map(Number);
    const now = new Date();
    const scheduled = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      hours,
      minutes,
      0,
      0,
    );
    if (now.getTime() < scheduled.getTime()) return false;
    return !lastAt || new Date(lastAt).getTime() < scheduled.getTime();
  }

  private async runAuto(settings: BackupSettings) {
    const localDir = this.localDir();
    mkdirSync(localDir, { recursive: true });
    const file = this.nextFilePath(localDir);
    const name = basename(file);
    const errors: string[] = [];
    let ok = false;
    try {
      await this.dump(file);
      ok = true;
      if (settings.cloudEnabled && settings.cloudPath) {
        try {
          mkdirSync(settings.cloudPath, { recursive: true });
          copyFileSync(file, join(settings.cloudPath, name));
        } catch (error) {
          errors.push('Cloud copy failed: ' + errorMessage(error));
        }
      }
      await this.applyRetention(
        settings.retention,
        settings.cloudEnabled ? settings.cloudPath : null,
      );
    } catch (error) {
      errors.push(errorMessage(error));
    }
    const record: BackupRunInfo = {
      at: new Date().toISOString(),
      ok,
      name: ok ? name : null,
      errors,
    };
    await this.writeSetting(LAST_AUTO_KEY, record).catch(() => undefined);
    this.logger.log('Automatic backup ' + (ok ? 'created ' + name : 'failed: ' + errors.join('; ')));
  }
}
