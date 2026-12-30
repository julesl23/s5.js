import type { FS5 } from './fs5.js';
import type {
  PutImageOptions,
  ImageReference,
  GetThumbnailOptions,
  ImageUpload,
  CreateImageGalleryOptions,
  GalleryManifest,
  GalleryManifestEntry
} from './media-types.js';
import type { ImageMetadata } from '../media/types.js';
import { MediaProcessor } from '../media/index.js';
import { ThumbnailGenerator } from '../media/thumbnail/generator.js';
import { isS5DirectoryLoadError } from './errors.js';

/**
 * The types a stored thumbnail is handed out in: what `ThumbnailGenerator` makes (jpeg, png, webp)
 * and the other picture formats an app may have stored there itself. Not SVG: it can carry script.
 */
const THUMBNAIL_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp']);

/**
 * Media extensions for FS5
 * These methods integrate media processing with the file system
 */
export class FS5MediaExtensions {
  constructor(private fs5: FS5) {}

  /**
   * Upload an image with automatic metadata extraction and thumbnail generation
   */
  async putImage(
    path: string,
    blob: Blob,
    options: PutImageOptions = {}
  ): Promise<ImageReference> {
    const {
      generateThumbnail = true,
      thumbnailOptions = {},
      extractMetadata = true,
      progressive = false,
      progressiveOptions,
      ...putOptions
    } = options;

    // Extract metadata if requested
    let metadata: ImageMetadata | undefined;
    if (extractMetadata) {
      metadata = await MediaProcessor.extractMetadata(blob);
    }

    // Upload the original image
    const arrayBuffer = await blob.arrayBuffer();
    const data = new Uint8Array(arrayBuffer);
    await this.fs5.put(path, data, {
      ...putOptions,
      mediaType: blob.type
    });

    const result: ImageReference = {
      path,
      metadata
    };

    // Generate and upload thumbnail if requested
    if (generateThumbnail) {
      const thumbnailPath = this.getThumbnailPath(path);

      try {
        const thumbnailResult = await ThumbnailGenerator.generateThumbnail(blob, {
          maxWidth: 256,
          maxHeight: 256,
          quality: 85,
          format: 'jpeg',
          ...thumbnailOptions
        });

        const thumbnailBuffer = await thumbnailResult.blob.arrayBuffer();
        const thumbnailData = new Uint8Array(thumbnailBuffer);

        await this.putThumbnail(thumbnailPath, thumbnailData, thumbnailResult.blob.type, !!putOptions.encryption);

        result.thumbnailPath = thumbnailPath;
      } catch (error) {
        // Thumbnail generation failed, but original upload succeeded
        console.warn('Thumbnail generation failed:', error);
      }
    }

    return result;
  }

  /**
   * Get a thumbnail for an image, generating on-demand if needed
   */
  async getThumbnail(
    path: string,
    options: GetThumbnailOptions = {}
  ): Promise<Blob> {
    const { thumbnailOptions = {}, cache = true } = options;

    // Check for pre-generated thumbnail
    const thumbnailPath = this.getThumbnailPath(path);
    let thumbnailData: Uint8Array | string | undefined;

    try {
      thumbnailData = await this.fs5.get(thumbnailPath);
    } catch (error) {
      // A retryable load error means the cached thumbnail (or its parent dir) is
      // transiently unavailable, NOT absent — surface it so the caller can retry
      // and reuse the cached thumbnail, instead of redundantly re-downloading the
      // full source image and regenerating/overwriting a thumbnail that is merely
      // propagating. A genuinely-absent thumbnail returns undefined (no throw).
      if ((isS5DirectoryLoadError(error) && (error as any).retryable)) {
        throw error;
      }
      // Thumbnail directory might not exist yet, which is fine
      thumbnailData = undefined;
    }

    if (thumbnailData) {
      // Found something at the thumbnail's path. Only what this library stores there is handed out:
      // raw bytes of one of the three image types a thumbnail is made in. Anything else (a page of
      // HTML with its own type, a text that decodes to a number or an object) is ignored, and the
      // thumbnail is made again from the image below.
      const metadata = await this.fs5.getMetadata(thumbnailPath);
      const mimeType = metadata?.mediaType;
      if (thumbnailData instanceof Uint8Array && typeof mimeType === 'string' && THUMBNAIL_TYPES.has(mimeType)) {
        return new Blob([new Uint8Array(thumbnailData)], { type: mimeType });
      }
    }

    // No thumbnail exists, generate on-demand
    const image = await this.fs5._read(path);
    if (!image?.content) {
      throw new Error(`Image not found: ${path}`);
    }

    const metadata = await this.fs5.getMetadata(path);
    const mimeType = metadata?.mediaType;

    if (!mimeType || !mimeType.startsWith('image/')) {
      throw new Error(`File is not an image: ${path}`);
    }

    const blob = new Blob([new Uint8Array(image.content as Uint8Array)], { type: mimeType });

    const thumbnailResult = await ThumbnailGenerator.generateThumbnail(blob, {
      maxWidth: 256,
      maxHeight: 256,
      quality: 85,
      format: 'jpeg',
      ...thumbnailOptions
    });

    // Cache the generated thumbnail if requested
    if (cache) {
      const thumbnailBuffer = await thumbnailResult.blob.arrayBuffer();
      const thumbnailDataArr = new Uint8Array(thumbnailBuffer);

      try {
        await this.putThumbnail(thumbnailPath, thumbnailDataArr, thumbnailResult.blob.type, image.encrypted);
      } catch (error) {
        // Cache write failed, but we still have the thumbnail
        console.warn('Failed to cache thumbnail:', error);
      }
    }

    return thumbnailResult.blob;
  }

  /**
   * Store a thumbnail. That of an encrypted image is encrypted as well, always with a new key: never
   * with the image's own one, which may be a key of the app. If that fails, it is not stored.
   */
  private async putThumbnail(path: string, data: Uint8Array, mediaType: string, encrypted: boolean): Promise<void> {
    await this.fs5.put(path, data, {
      mediaType,
      ...(encrypted ? { encryption: { algorithm: 'xchacha20-poly1305' as const } } : {})
    });
  }

  /**
   * Get metadata for an image
   */
  async getImageMetadata(path: string): Promise<ImageMetadata> {
    // Get the image data
    const imageData = await this.fs5.get(path);
    if (!imageData) {
      throw new Error(`Image not found: ${path}`);
    }

    const metadata = await this.fs5.getMetadata(path);
    const mimeType = metadata?.mediaType;

    if (!mimeType || !mimeType.startsWith('image/')) {
      throw new Error(`File is not an image: ${path}`);
    }

    const blob = new Blob([new Uint8Array(imageData as Uint8Array)], { type: mimeType });

    return await MediaProcessor.extractMetadata(blob) as ImageMetadata;
  }

  /**
   * Create an image gallery by uploading multiple images
   */
  async createImageGallery(
    galleryPath: string,
    images: ImageUpload[],
    options: CreateImageGalleryOptions = {}
  ): Promise<ImageReference[]> {
    const {
      concurrency = 4,
      generateThumbnails = true,
      thumbnailOptions = {},
      onProgress,
      createManifest = true
    } = options;

    if (images.length === 0) {
      return [];
    }

    const results: ImageReference[] = [];
    let completed = 0;

    // Process images in batches based on concurrency
    for (let i = 0; i < images.length; i += concurrency) {
      const batch = images.slice(i, i + concurrency);

      const batchResults = await Promise.all(
        batch.map(async (image) => {
          const imagePath = `${galleryPath}/${image.name}`;

          const result = await this.putImage(imagePath, image.blob, {
            generateThumbnail: generateThumbnails,
            thumbnailOptions,
            extractMetadata: true
          });

          // Merge any provided metadata
          if (image.metadata && result.metadata) {
            result.metadata = {
              ...result.metadata,
              ...image.metadata
            } as ImageMetadata;
          } else if (image.metadata) {
            result.metadata = image.metadata as ImageMetadata;
          }

          completed++;
          if (onProgress) {
            onProgress(completed, images.length);
          }

          return result;
        })
      );

      results.push(...batchResults);
    }

    // Create manifest.json if requested
    if (createManifest) {
      const manifest: GalleryManifest = {
        created: new Date().toISOString(),
        count: results.length,
        images: results.map((result): GalleryManifestEntry => ({
          name: result.path.split('/').pop() || '',
          path: result.path,
          thumbnailPath: result.thumbnailPath,
          metadata: result.metadata
        }))
      };

      const manifestData = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
      await this.fs5.put(`${galleryPath}/manifest.json`, manifestData, {
        mediaType: 'application/json'
      });
    }

    return results;
  }

  /**
   * Get the thumbnail path for a given image path
   */
  private getThumbnailPath(imagePath: string): string {
    const parts = imagePath.split('/');
    const filename = parts.pop() || '';
    const directory = parts.join('/');

    if (directory) {
      return `${directory}/.thumbnails/${filename}`;
    } else {
      return `.thumbnails/${filename}`;
    }
  }
}
