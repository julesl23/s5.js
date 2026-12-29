/**
 * Core S5.js exports without media processing
 * Lighter bundle for applications that don't need media features
 */

// Main S5 classes
export { S5 } from '../s5.js';
export { FS5 } from '../fs/fs5.js';
export { S5DirectoryLoadError, isS5DirectoryLoadError } from '../fs/errors.js';
export type { S5DirectoryLoadReason } from '../fs/errors.js';
export { S5RegistryUnavailableError, isS5RegistryUnavailableError } from '../node/errors.js';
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
} from '../identity/errors.js';
export { isS5PathNotFoundError } from '../fs/errors.js';
export {
  S5FileKeyLostError,
  isS5FileKeyLostError,
  S5FolderFormatError,
  isS5FolderFormatError,
  S5InvalidPathError,
  isS5InvalidPathError,
  S5EncryptedFileError,
  isS5EncryptedFileError,
} from '../fs/errors.js';
export type { StorageServicesStatus, StorageServicesState, StorageServicesOptions, BlobMissCacheOptions } from '../identity/api.js';
export type { PortalAttempt, PortalOperation, PortalErrorReason } from '../identity/errors.js';
export type { PortalRetryOptions } from '../identity/portal-policy.js';
export type { RepairResult, S5EncryptedFileReason } from '../fs/errors.js';
export type { UploadFileOptions, UploadFileProgress, UploadedFile } from '../fs/large-upload.js';
export type { OpenFileOptions, EncryptedFile } from '../fs/large-download.js';
export { S5UserIdentity } from '../identity/identity.js';
export { S5Node } from '../node/node.js';
export { S5APIInterface } from '../api/s5.js';
export { CryptoImplementation } from '../api/crypto.js';
export { JSCryptoImplementation } from '../api/crypto/js.js';

// Export connection types
export type { ConnectionStatus } from '../node/p2p.js';

// Export utility classes
export { DirectoryWalker } from '../fs/utils/walker.js';
export { BatchOperations } from '../fs/utils/batch.js';

// Export core types
export type {
  DirV1,
  FileRef,
  DirRef,
  DirLink,
  PutOptions,
  GetOptions,
  ListOptions,
  ListResult,
  CursorData
} from '../fs/dirv1/types.js';

// Export utility types
export type {
  WalkOptions,
  WalkResult,
  WalkStats
} from '../fs/utils/walker.js';

export type {
  BatchOptions,
  BatchProgress,
  BatchResult
} from '../fs/utils/batch.js';