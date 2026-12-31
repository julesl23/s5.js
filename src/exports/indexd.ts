/**
 * S5.js on a user's own Sia storage account (indexd), without a portal and without S5 peers.
 * EXPERIMENTAL. Needs the Sia SDK: `npm install @julesl23/s5js @siafoundation/sia-storage@0.2.0`.
 */
export {
  S5IndexdStorageFullError, isS5IndexdStorageFullError,
  S5IndexdAppLimitError, isS5IndexdAppLimitError,
  S5IndexdApprovalError, isS5IndexdApprovalError,
  S5IndexerUnavailableError, isS5IndexerUnavailableError,
  S5IndexdEnvironmentError, isS5IndexdEnvironmentError,
  S5IndexdUnsupportedError, isS5IndexdUnsupportedError,
  S5IndexdWriteConflictError, isS5IndexdWriteConflictError,
  S5IndexdLocalStorageError, isS5IndexdLocalStorageError,
  S5IndexdWaitingLimitError, isS5IndexdWaitingLimitError,
  S5IndexdAccountEmptiedError, isS5IndexdAccountEmptiedError,
  S5IndexdUpdateRequiredError, isS5IndexdUpdateRequiredError,
  S5IndexdWaitingChangesError, isS5IndexdWaitingChangesError,
  S5IndexdClosedError, isS5IndexdClosedError,
} from "../indexd/errors.js";
export type { FreeingSpace, S5IndexdApprovalReason, S5IndexdEnvironmentReason, S5IndexdUpdateReason } from "../indexd/errors.js";
export type { IndexdApp } from "../indexd/port.js";
export { S5Indexd, generateAppId } from "../indexd/connect.js";
export type { ApprovalStep, ConnectOptions, ConnectResult, MaintainOptions, MaintainResult } from "../indexd/connect.js";
export { directoryStore } from "../indexd/local-store.js";
export type { LocalStorage, LocalStore } from "../indexd/local-store.js";
export { parseConflictCopyName } from "../indexd/redo.js";
export type { Blocked, BlockedReason, IndexdEvent, IndexdStatus } from "../indexd/status.js";
export type { PortAccount as IndexdAccount } from "../indexd/port.js";
