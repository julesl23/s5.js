// Main entry point for S5.js library
export { S5 } from './s5.js';
export { FS5 } from './fs/fs5.js';
export { S5DirectoryLoadError, isS5DirectoryLoadError } from './fs/errors.js';
export type { S5DirectoryLoadReason } from './fs/errors.js';
export { S5RegistryUnavailableError, isS5RegistryUnavailableError } from './node/errors.js';
export {
  S5PortalError,
  isS5PortalError,
  S5BlobUnavailableError,
  isS5BlobUnavailableError,
  S5BlobNotFoundError,
  isS5BlobNotFoundError,
  S5StorageServicesUnavailableError,
  isS5StorageServicesUnavailableError,
  S5AbortError,
  isS5AbortError,
} from './identity/errors.js';
export { isS5PathNotFoundError } from './fs/errors.js';
export {
  S5FileKeyLostError,
  isS5FileKeyLostError,
  S5FolderFormatError,
  isS5FolderFormatError,
  S5InvalidPathError,
  isS5InvalidPathError,
  S5EncryptedFileError,
  isS5EncryptedFileError,
} from './fs/errors.js';
export type { StorageServicesStatus, StorageServicesState, StorageServicesOptions, BlobMissCacheOptions } from './identity/api.js';
export type { PortalAttempt, PortalOperation, PortalErrorReason } from './identity/errors.js';
export type { PortalRetryOptions } from './identity/portal-policy.js';
export type { RepairResult, S5EncryptedFileReason } from './fs/errors.js';
export type { UploadFileOptions, UploadFileProgress, UploadedFile } from './fs/large-upload.js';
export type { OpenFileOptions, EncryptedFile } from './fs/large-download.js';
export { S5UserIdentity } from './identity/identity.js';
export { S5Node } from './node/node.js';
export { S5APIInterface } from './api/s5.js';
export { CryptoImplementation } from './api/crypto.js';
export { JSCryptoImplementation } from './api/crypto/js.js';

// Export connection types
export type { ConnectionStatus } from './node/p2p.js';

// Export challenge type constants for portal authentication
export { CHALLENGE_TYPE_REGISTER, CHALLENGE_TYPE_LOGIN } from './account/sign_challenge.js';

// Export utility classes
export { DirectoryWalker } from './fs/utils/walker.js';
export { BatchOperations } from './fs/utils/batch.js';

// Export advanced CID-aware API
export { FS5Advanced } from './fs/fs5-advanced.js';
export { formatCID, parseCID, verifyCID, cidToString, detectCIDFormat, cidStringToHash, cidToDownloadFormat } from './fs/cid-utils.js';
export type { CIDFormat } from './fs/cid-utils.js';

// Export media processing classes
export { MediaProcessor } from './media/index.js';
export { CanvasMetadataExtractor } from './media/fallback/canvas.js';
export { WASMModule } from './media/wasm/module.js';
export { ThumbnailGenerator } from './media/thumbnail/generator.js';
export { ProgressiveImageLoader } from './media/progressive/loader.js';

// Export types
export type {
  DirV1,
  FileRef,
  DirRef,
  DirLink,
  BlobLocation,
  HAMTShardingConfig,
  PutOptions,
  GetOptions,
  ListOptions,
  ListResult,
  CursorData
} from './fs/dirv1/types.js';

// Export FS5 media integration types
export type {
  PutImageOptions,
  ImageReference,
  ImageUpload,
  GetThumbnailOptions,
  CreateImageGalleryOptions,
  GalleryManifest,
  GalleryManifestEntry
} from './fs/media-types.js';

// Export utility types
export type {
  WalkOptions,
  WalkResult,
  WalkStats
} from './fs/utils/walker.js';

export type {
  BatchOptions,
  BatchProgress,
  BatchResult
} from './fs/utils/batch.js';

// Export media types
export type {
  ImageMetadata,
  MediaOptions,
  InitializeOptions,
  ImageFormat,
  ColorSpace,
  ExifData,
  HistogramData,
  DominantColor,
  AspectRatio,
  Orientation,
  ProcessingSpeed,
  SamplingStrategy,
  ThumbnailOptions,
  ThumbnailResult,
  ProgressiveLoadingOptions,
  ProgressiveLayer
} from './media/types.js';