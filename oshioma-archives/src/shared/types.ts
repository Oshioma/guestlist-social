// Types shared by the server and the React UI.

export type BackupStatus =
  | "pending"
  | "in_progress" // being worked on (manual guide open, or automation running)
  | "generation_started" // "Generate Backup" was clicked; completion not yet confirmed
  | "generated" // server-side backup confirmed complete
  | "needs_check" // something is uncertain; a human must look before anything is retried
  | "failed"
  | "skipped";

export type DownloadStatus = "pending" | "downloading" | "downloaded" | "failed";
export type VerifyStatus = "pending" | "verifying" | "verified" | "warning" | "failed";

export interface Account {
  id: number;
  username: string;
  domain: string;
  ip: string | null;
  createdAt: string | null; // ISO date (yyyy-mm-dd) when parseable
  createdRaw: string | null;
  diskUsedBytes: number | null;
  diskQuotaBytes: number | null; // null = unlimited / unknown
  suspended: boolean;
  plan: string | null;
  owner: string | null;
  backupStatus: BackupStatus;
  downloadStatus: DownloadStatus;
  verifyStatus: VerifyStatus;
  isTest: boolean;
  manualDone: boolean;
  lastError: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  quotaState: "ok" | "near" | "over" | "unlimited" | "unknown";
}

export type IssueSeverity = "info" | "warning" | "error";

export interface Issue {
  severity: IssueSeverity;
  code: string;
  message: string;
}

export interface Inventory {
  rootPrefix: string | null;
  totalEntries: number;
  uncompressedBytes: number;
  website: { files: number; bytes: number; htmlFiles: number; phpFiles: number; swfFiles: number };
  homedirOtherFiles: number;
  databases: { name: string; bytes: number }[];
  email: {
    accounts: string[]; // user@domain from etc/<domain>/passwd
    mailboxes: { mailbox: string; messages: number }[];
    totalMessages: number;
  };
  config: { files: number; present: string[] };
  dns: {
    zones: string[];
    mx: { zone: string; host: string }[];
    ns: { zone: string; host: string }[];
    a: { zone: string; name: string; ip: string }[];
  };
  domains: { main: string | null; addon: string[]; sub: string[]; parked: string[] };
  techHints: string[];
  nestedHomedirTar: boolean;
  symlinks: { path: string; target: string; escapes: boolean }[];
  symlinkCount: number;
  hardlinkCount: number;
  specialFiles: number;
  unsafePaths: string[];
  components: { website: boolean; databases: boolean; email: boolean; config: boolean };
}

export interface ArchiveRecord {
  id: number;
  accountId: number;
  fileName: string;
  relPath: string;
  sizeBytes: number;
  sha256: string | null;
  sourcePath: string | null;
  ingestedAt: string;
  gzipOk: boolean | null;
  tarOk: boolean | null;
  checksumOk: boolean | null;
  uncompressedBytes: number | null;
  entryCount: number | null;
  inventory: Inventory | null;
  issues: Issue[];
  status: "pending" | "verifying" | "verified" | "warning" | "failed";
  verifiedAt: string | null;
}

export interface Job {
  id: number;
  type: "ingest" | "verify" | "extract";
  accountId: number | null;
  archiveId: number | null;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: number;
  error: string | null;
  attempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  label: string;
}

export interface EventEntry {
  id: number;
  accountId: number | null;
  at: string;
  level: "info" | "warn" | "error" | "success";
  message: string;
}

export interface AutomationState {
  permissionConfirmed: boolean;
  permissionStatement: string | null;
  permissionReference: string | null;
  permissionConfirmedAt: string | null;
  testPassed: boolean;
  testAccountId: number | null;
  running: boolean;
  stopRequested: boolean;
  currentAccountId: number | null;
  currentStep: number; // 0..11
  stepLabel: string | null;
  stoppedReason: string | null;
  queue: number[];
  log: { at: string; message: string; level: "info" | "warn" | "error" | "success" }[];
}

export interface BrowserState {
  open: boolean;
  url: string | null;
  error: string | null;
}

export interface Summary {
  totalWebsites: number;
  totalStorageBytes: number;
  backedUp: number; // downloaded
  pending: number;
  failed: number;
  needsCheck: number;
  verified: number;
  warnings: number;
  progressPct: number;
  etaSeconds: number | null;
  throughputBytesPerSec: number | null;
  storage: {
    archiveRoot: string;
    estimatedArchiveBytes: number;
    estimatedTotalWithExtractionBytes: number;
    freeBytes: number | null;
    sufficient: boolean | null;
  };
  quotaAlerts: { near: number; over: number };
  queuePaused: boolean;
  activeJob: Job | null;
  queuedJobs: number;
  automation: AutomationState;
  browser: BrowserState;
  unmatchedDownloads: number;
}

export interface ImportPreview {
  rows: {
    username: string;
    domain: string;
    ip: string | null;
    createdAt: string | null;
    createdRaw: string | null;
    diskUsedBytes: number | null;
    diskQuotaBytes: number | null;
    suspended: boolean;
    plan: string | null;
    owner: string | null;
  }[];
  mapping: Record<string, string | null>;
  unmappedHeaders: string[];
  warnings: string[];
  errors: string[];
}

export interface Settings {
  whmUrl: string;
  watchFolder: string;
  copyMode: "copy" | "move";
  maxUncompressedGiB: number;
  maxEntries: number;
  backupTimeoutMinutes: number;
}

export interface UnmatchedDownload {
  path: string;
  fileName: string;
  sizeBytes: number;
  guessedUsername: string | null;
}
