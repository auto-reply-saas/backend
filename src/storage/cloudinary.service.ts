import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';
import { env } from '../config/env';
import { ExternalServiceError } from '../utils/errors';
import { createLogger } from '../utils/logger';

const log = createLogger({ module: 'cloudinary' });

export type CloudinaryResourceType = 'image' | 'video' | 'raw';
export type WorkspaceFolderType = 'media' | 'kb';

export interface UploadResult {
  secureUrl: string;
  publicId: string;
  resourceType: CloudinaryResourceType;
  bytes: number;
  format: string;
  mimeType: string;
}

export function getUploadsRootDir(): string {
  return path.resolve(process.cwd(), 'uploads');
}

export function resolveResourceType(mimeType: string): CloudinaryResourceType {
  const normalized = mimeType.toLowerCase().split(';')[0].trim();
  if (normalized.startsWith('image/')) {
    return 'image';
  }
  if (normalized.startsWith('video/') || normalized.startsWith('audio/')) {
    return 'video';
  }
  return 'raw';
}

export function getWorkspaceFolder(workspaceId: string, folderType: WorkspaceFolderType): string {
  return `workspaces/${workspaceId}/${folderType}`;
}

function inferExtension(mimeType: string, filename?: string): string {
  if (filename) {
    const ext = path.extname(filename);
    if (ext) return ext.toLowerCase();
  }
  const normalized = mimeType.toLowerCase().split(';')[0].trim();
  const map: Record<string, string> = {
    'application/pdf': '.pdf',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'audio/ogg': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'video/mp4': '.mp4',
  };
  return map[normalized] ?? '.bin';
}

export class CloudinaryService {
  private configuredCloudName = '';

  public isConfigured(): boolean {
    const name = env.CLOUDINARY_CLOUD_NAME.trim();
    const key = env.CLOUDINARY_API_KEY.trim();
    const secret = env.CLOUDINARY_API_SECRET.trim();
    return (
      name.length > 0 &&
      key.length > 0 &&
      secret.length > 0 &&
      !name.startsWith('your_') &&
      !key.startsWith('your_')
    );
  }

  private ensureCloudinaryConfig(): void {
    const name = env.CLOUDINARY_CLOUD_NAME.trim();
    if (this.configuredCloudName !== name) {
      cloudinary.config({
        cloud_name: name,
        api_key: env.CLOUDINARY_API_KEY.trim(),
        api_secret: env.CLOUDINARY_API_SECRET.trim(),
        secure: true,
      });
      this.configuredCloudName = name;
    }
  }

  private async uploadLocal(params: {
    workspaceId: string;
    folderType: WorkspaceFolderType;
    buffer: Buffer;
    mimeType: string;
    filename?: string;
    resourceType: CloudinaryResourceType;
  }): Promise<UploadResult> {
    const folder = getWorkspaceFolder(params.workspaceId, params.folderType);
    const ext = inferExtension(params.mimeType, params.filename);
    const baseName = params.filename
      ? path
          .basename(params.filename, path.extname(params.filename))
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 60)
      : 'asset';
    const uniqueFileName = `${baseName}-${crypto.randomUUID().slice(0, 8)}${ext}`;

    const targetDir = path.join(getUploadsRootDir(), 'workspaces', params.workspaceId, params.folderType);
    await fs.mkdir(targetDir, { recursive: true });
    const targetPath = path.join(targetDir, uniqueFileName);
    await fs.writeFile(targetPath, params.buffer);

    const relativeUrlPath = `${folder}/${uniqueFileName}`;
    const baseUrl = env.APP_URL.replace(/\/+$/, '');
    const secureUrl = `${baseUrl}/uploads/${relativeUrlPath}`;

    log.debug(
      { workspaceId: params.workspaceId, targetPath, secureUrl },
      'Cloudinary not configured; saved file to local uploads storage',
    );

    return {
      secureUrl,
      publicId: `local:${relativeUrlPath}`,
      resourceType: params.resourceType,
      bytes: params.buffer.length,
      format: ext.replace(/^\./, ''),
      mimeType: params.mimeType,
    };
  }

  public async readLocalAsset(publicId: string): Promise<Buffer> {
    const relativePath = publicId.replace(/^local:/, '');
    const resolved = path.resolve(getUploadsRootDir(), relativePath);
    const root = getUploadsRootDir();
    if (!resolved.startsWith(root)) {
      throw new ExternalServiceError('LocalStorage', 'Invalid local asset path');
    }
    return fs.readFile(resolved);
  }

  public async uploadBuffer(params: {
    workspaceId: string;
    folderType: WorkspaceFolderType;
    buffer: Buffer;
    mimeType: string;
    filename?: string;
  }): Promise<UploadResult> {
    const resourceType = resolveResourceType(params.mimeType);

    if (!this.isConfigured()) {
      return this.uploadLocal({
        ...params,
        resourceType,
      });
    }

    this.ensureCloudinaryConfig();
    const folder = getWorkspaceFolder(params.workspaceId, params.folderType);

    const sanitizedFilename = params.filename
      ? params.filename.replace(/[^a-zA-Z0-9._-]/g, '_')
      : undefined;

    const result = await new Promise<UploadApiResponse>((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: resourceType,
          use_filename: Boolean(sanitizedFilename),
          filename_override: sanitizedFilename,
          unique_filename: true,
          overwrite: false,
        },
        (error, response) => {
          if (error || !response) {
            reject(
              new ExternalServiceError(
                'Cloudinary',
                error?.message ?? 'Upload failed without response',
                error,
              ),
            );
            return;
          }
          resolve(response);
        },
      );

      uploadStream.end(params.buffer);
    });

    log.debug(
      {
        workspaceId: params.workspaceId,
        folder,
        resourceType,
        publicId: result.public_id,
      },
      'Uploaded buffer to Cloudinary',
    );

    return {
      secureUrl: result.secure_url,
      publicId: result.public_id,
      resourceType,
      bytes: result.bytes,
      format: result.format ?? '',
      mimeType: params.mimeType,
    };
  }

  public async uploadFromRemoteUrl(params: {
    workspaceId: string;
    folderType: WorkspaceFolderType;
    url: string;
    mimeType?: string;
    headers?: Record<string, string>;
    filename?: string;
  }): Promise<UploadResult> {
    const response = await fetch(params.url, {
      method: 'GET',
      headers: params.headers,
    });

    if (!response.ok) {
      throw new ExternalServiceError(
        'Cloudinary',
        `Failed to fetch remote media (${response.status} ${response.statusText})`,
      );
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const detectedMime =
      params.mimeType ||
      response.headers.get('content-type') ||
      'application/octet-stream';

    return this.uploadBuffer({
      workspaceId: params.workspaceId,
      folderType: params.folderType,
      buffer,
      mimeType: detectedMime,
      filename: params.filename,
    });
  }

  public async deleteAsset(
    publicId: string,
    resourceType: CloudinaryResourceType,
  ): Promise<void> {
    if (publicId.startsWith('local:')) {
      const relativePath = publicId.replace(/^local:/, '');
      const resolved = path.resolve(getUploadsRootDir(), relativePath);
      if (resolved.startsWith(getUploadsRootDir())) {
        await fs.unlink(resolved).catch(() => undefined);
      }
      return;
    }

    if (!this.isConfigured()) {
      return;
    }

    this.ensureCloudinaryConfig();
    await cloudinary.uploader.destroy(publicId, {
      resource_type: resourceType,
      invalidate: true,
    });
  }
}

export const cloudinaryService = new CloudinaryService();
