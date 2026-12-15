import { HttpStatus, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MovaErrorCode,
  MovaHttpException,
  isSupabaseStorageConfigured,
  supabaseDownloadObject,
  supabaseKycBucket,
  supabaseUploadObject,
  supabaseUploadsBucket,
} from '@mova/shared';
import { randomUUID } from 'crypto';
import type { Response } from 'express';
import { existsSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { basename, join, resolve, sep } from 'path';
import { PrismaService } from '../prisma/prisma.service';

const MAX_BYTES = 5 * 1024 * 1024;
type UploadCategory = 'parcels' | 'menu' | 'vehicles' | 'moving' | 'kyc' | 'electricity' | 'advance';

/** Justificatifs personnels (KYC, reçus de courant) : bucket privé. */
function isPrivateCategory(category: UploadCategory): boolean {
  return category === 'kyc' || category === 'electricity' || category === 'advance';
}

@Injectable()
export class UploadsService implements OnModuleInit {
  private readonly logger = new Logger(UploadsService.name);
  private syncRunning = false;

  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
  ) {}

  private get = (key: string) => this.config.get<string>(key);

  private get isProduction(): boolean {
    const env = (this.get('APP_ENV') ?? this.get('NODE_ENV') ?? '').toLowerCase();
    return env === 'production' || env === 'prod';
  }

  onModuleInit() {
    if (!isSupabaseStorageConfigured(this.get)) {
      if (this.isProduction) {
        this.logger.error(
          'SUPABASE_SERVICE_ROLE_KEY absent — les photos partenaires seront perdues au prochain redeploy si Postgres échoue aussi. Configurez Supabase sur Render.',
        );
      }
    } else {
      // Background: push legacy Postgres blobs to Supabase after boot (non-blocking).
      setTimeout(() => {
        void this.syncPostgresMediaToSupabase({ limit: 200 }).catch((err) => {
          this.logger.warn(`Supabase media sync skipped: ${err instanceof Error ? err.message : String(err)}`);
        });
      }, 15_000);
    }
    setTimeout(() => {
      void this.logOrphanedMenuImageRefs().catch(() => undefined);
    }, 20_000);
  }

  /** Detect menu/vehicle image URLs that point at missing durable objects (pre-persist era). */
  private async logOrphanedMenuImageRefs() {
    try {
      const restos = await this.prisma.restaurant.findMany({
        where: { menuItems: { not: null } },
        select: { id: true, name: true, menuItems: true },
        take: 500,
      });
      const refs = new Set<string>();
      for (const r of restos) {
        const text = typeof r.menuItems === 'string' ? r.menuItems : JSON.stringify(r.menuItems ?? '');
        for (const m of text.matchAll(/\/api\/uploads\/menu\/([a-zA-Z0-9._-]+)/g)) {
          if (m[1]) refs.add(m[1]);
        }
      }
      if (refs.size === 0) return;
      const present = await this.prisma.uploadedMedia.findMany({
        where: { category: 'menu', filename: { in: [...refs] } },
        select: { filename: true },
      });
      const ok = new Set(present.map((p) => p.filename));
      const missing = [...refs].filter((f) => !ok.has(f));
      if (missing.length > 0) {
        this.logger.warn(
          `Photos menu orphelines (URL en catalogue, fichier absent de Postgres/Supabase — re-upload partenaire requis): ${missing.length}/${refs.size}`,
        );
      }
    } catch (err) {
      this.logger.debug(
        `Orphan media scan skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async uploadParcelPhoto(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('parcels', base64, mimeType);
  }

  async uploadMenuPhoto(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('menu', base64, mimeType);
  }

  async uploadVehiclePhoto(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('vehicles', base64, mimeType);
  }

  async uploadMovingPhoto(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('moving', base64, mimeType);
  }

  async uploadKycDocument(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('kyc', base64, mimeType);
  }

  async uploadElectricityReceipt(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('electricity', base64, mimeType);
  }

  /** Reçu signé d'un dépôt d'argent chez un partenaire (avance SENGA). */
  async uploadAdvanceReceipt(base64: string, mimeType = 'image/jpeg') {
    return this.uploadImage('advance', base64, mimeType);
  }

  private mimeForFilename(filename: string, fallback?: string): string {
    const ext = filename.split('.').pop()?.toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'pdf') return 'application/pdf';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    return fallback ?? 'application/octet-stream';
  }

  /**
   * Sert un fichier : cache disque → PostgreSQL → Supabase (après redeploy Render).
   */
  async serveUploadedFile(category: UploadCategory, filename: string, res: Response) {
    const safe = filename.replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safe) throw new NotFoundException('Fichier introuvable');
    const filePath = this.localUploadPath(category, safe);
    if (!filePath) throw new NotFoundException('Fichier introuvable');
    if (existsSync(filePath)) {
      res.setHeader('Content-Type', this.mimeForFilename(safe));
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.sendFile(filePath);
    }

    const fromDb = await this.prisma.uploadedMedia.findUnique({
      where: { category_filename: { category, filename: safe } },
    });
    if (fromDb) {
      await this.recacheLocal(category, safe, fromDb.data).catch(() => undefined);
      // Best-effort: if this row never made it to Supabase, push it now.
      void this.pushOneToSupabase(category as UploadCategory, safe, Buffer.from(fromDb.data), fromDb.mimeType);
      res.setHeader('Content-Type', this.mimeForFilename(safe));
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.send(Buffer.from(fromDb.data));
    }

    if (isSupabaseStorageConfigured(this.get)) {
      const bucket = isPrivateCategory(category) ? supabaseKycBucket(this.get) : supabaseUploadsBucket(this.get);
      const objectPath = `${category}/${safe}`;
      const downloaded = await supabaseDownloadObject(this.get, { bucket, objectPath });
      if (downloaded.success && downloaded.body) {
        await this.persistDurable(category, safe, downloaded.body, downloaded.contentType ?? this.mimeForFilename(safe));
        res.setHeader('Content-Type', this.mimeForFilename(safe));
        res.setHeader('Cache-Control', 'private, max-age=300');
        return res.send(downloaded.body);
      }
      this.logger.warn(`Upload miss local+db+supabase ${objectPath}: ${downloaded.message}`);
    }

    throw new NotFoundException('Fichier introuvable');
  }

  private async uploadImage(category: UploadCategory, base64: string, mimeType = 'image/jpeg') {
    const raw = base64.includes(',') ? base64.split(',')[1]! : base64;
    const buffer = Buffer.from(raw, 'base64');
    if (!buffer.length) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Image invalide ou vide.');
    }
    if (buffer.length > MAX_BYTES) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Image trop volumineuse (max 5 Mo).');
    }

    const ext = mimeType.includes('png')
      ? 'png'
      : mimeType.includes('webp')
        ? 'webp'
        : mimeType.includes('pdf')
          ? 'pdf'
          : 'jpg';
    const id = randomUUID();
    const objectPath = `${category}/${id}.${ext}`;
    const filename = `${id}.${ext}`;
    const photoUrl = `/api/uploads/${category}/${filename}`;
    // Derived from our own extension — never echo the client mimeType (text/html → stored XSS).
    const contentType = this.mimeForFilename(filename);

    let storage: 'supabase+db' | 'db' | 'local' = 'db';
    let bucket: string | undefined;
    let cloudinaryMockUrl = photoUrl;

    if (isSupabaseStorageConfigured(this.get)) {
      bucket = isPrivateCategory(category) ? supabaseKycBucket(this.get) : supabaseUploadsBucket(this.get);
      const result = await supabaseUploadObject(this.get, {
        bucket,
        objectPath,
        body: buffer,
        contentType,
        signedUrlExpiresIn: 7 * 24 * 3600,
      });
      if (result.success) {
        storage = 'supabase+db';
        cloudinaryMockUrl = result.signedUrl ?? result.publicUrl ?? photoUrl;
      } else {
        this.logger.error(`Supabase upload failed (${category}): ${result.message}`);
        // Production: require object storage when configured — do not silently stay Postgres-only.
        if (this.isProduction) {
          throw new MovaHttpException(
            MovaErrorCode.INTERNAL_ERROR,
            HttpStatus.BAD_GATEWAY,
            result.message ?? 'Échec stockage image sur Supabase.',
          );
        }
      }
    } else if (this.isProduction) {
      // Production must not accept disk-only uploads (Render filesystem is wiped on deploy).
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Stockage images indisponible (Supabase non configuré). Réessayez plus tard.',
      );
    }

    // Always persist to Postgres so redeploys do not wipe partner photos (dual-write).
    await this.persistDurable(category, filename, buffer, contentType);

    // Hard verify: never return a URL that would 404 after the next Render deploy.
    const verified = await this.prisma.uploadedMedia.findUnique({
      where: { category_filename: { category, filename } },
      select: { id: true },
    });
    if (!verified) {
      this.logger.error(`Upload ${category}/${filename} missing from Postgres after upsert`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.BAD_GATEWAY,
        'Échec de persistance de la photo. Réessayez.',
      );
    }

    return {
      photoUrl,
      cloudinaryMockUrl,
      storage,
      ...(bucket ? { bucket, path: objectPath } : {}),
    };
  }

  /**
   * Push rows from `uploaded_media` (Postgres) to Supabase Storage.
   * Idempotent (x-upsert). Safe to re-run.
   */
  async syncPostgresMediaToSupabase(opts?: { limit?: number; category?: UploadCategory }) {
    if (!isSupabaseStorageConfigured(this.get)) {
      return { ok: false as const, reason: 'supabase_not_configured', synced: 0, failed: 0, scanned: 0 };
    }
    if (this.syncRunning) {
      return { ok: false as const, reason: 'already_running', synced: 0, failed: 0, scanned: 0 };
    }
    this.syncRunning = true;
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    let synced = 0;
    let failed = 0;
    let scanned = 0;
    try {
      const rows = await this.prisma.uploadedMedia.findMany({
        where: opts?.category ? { category: opts.category } : undefined,
        orderBy: { createdAt: 'asc' },
        take: limit,
        select: { category: true, filename: true, mimeType: true, data: true },
      });
      scanned = rows.length;
      for (const row of rows) {
        const category = row.category as UploadCategory;
        const ok = await this.pushOneToSupabase(category, row.filename, Buffer.from(row.data), row.mimeType);
        if (ok) synced += 1;
        else failed += 1;
      }
      this.logger.log(`Supabase media sync: scanned=${scanned} synced=${synced} failed=${failed}`);
      return { ok: true as const, synced, failed, scanned };
    } finally {
      this.syncRunning = false;
    }
  }

  private async pushOneToSupabase(
    category: UploadCategory,
    filename: string,
    buffer: Buffer,
    mimeType: string,
  ): Promise<boolean> {
    if (!isSupabaseStorageConfigured(this.get)) return false;
    const bucket = isPrivateCategory(category) ? supabaseKycBucket(this.get) : supabaseUploadsBucket(this.get);
    const objectPath = `${category}/${filename}`;
    const result = await supabaseUploadObject(this.get, {
      bucket,
      objectPath,
      body: buffer,
      contentType: mimeType || this.mimeForFilename(filename),
      signedUrlExpiresIn: 7 * 24 * 3600,
    });
    if (!result.success) {
      this.logger.warn(`Supabase sync miss ${objectPath}: ${result.message}`);
      return false;
    }
    return true;
  }

  private async persistDurable(category: UploadCategory, filename: string, buffer: Buffer, mimeType: string) {
    await this.prisma.uploadedMedia.upsert({
      where: { category_filename: { category, filename } },
      create: { category, filename, mimeType, data: buffer },
      update: { mimeType, data: buffer },
    });
    await this.recacheLocal(category, filename, buffer).catch(() => undefined);
  }

  private async recacheLocal(category: UploadCategory, filename: string, data: Buffer | Uint8Array) {
    const filePath = this.localUploadPath(category, filename);
    if (!filePath) return;
    await mkdir(join(process.cwd(), 'uploads', category), { recursive: true });
    await writeFile(filePath, Buffer.from(data));
  }

  /** Chemin local d'un fichier, ou null s'il sortirait du dossier de sa catégorie (« .. », etc.). */
  private localUploadPath(category: UploadCategory, filename: string): string | null {
    const root = resolve(process.cwd(), 'uploads', category);
    const name = basename(filename);
    if (!name || name === '.' || name === '..' || name !== filename) return null;
    const full = resolve(root, name);
    return full.startsWith(root + sep) ? full : null;
  }
}
