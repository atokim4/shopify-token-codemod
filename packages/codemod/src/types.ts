export type Confidence = "high" | "medium" | "low";

/** One place where the app reads the offline token from its own storage instead of through the SDK. */
export interface Site {
  file: string;
  line: number;
  /** e.g. `prisma.session.findFirst` */
  call: string;
  kind:
    | "session-read" // prisma.<session>.findFirst/findUnique/findMany with a shop
    | "raw-sql" // $queryRaw on the session table
    | "token-copy-write" // accessToken written into another table (afterAuth / install hook)
    | "token-copy-read"; // accessToken read from another table
  /** Source text of the shop expression the read is keyed on, when we could find it. */
  shop: string | null;
  /** Name of the enclosing function, if any. */
  inFunction: string | null;
  /** What we saw the token being used for. */
  evidence: string[];
  confidence: Confidence;
  action: "rewrite" | "flag" | "skip";
  /** Why it is flagged or skipped, or what the rewrite did. */
  note: string;
  /** Callers that get a fresh token once this helper is fixed (file:line). */
  callers?: string[];
}

export interface ConfigFinding {
  file: string | null;
  framework: "react-router" | "remix" | "express" | "unknown";
  sdkPackage: string | null;
  sdkRange: string | null;
  sdkSupportsExpiring: boolean | null;
  futureFlag: "on" | "off" | "absent" | "unknown";
  storage: "prisma" | "other" | "unknown";
  storageRange: string | null;
  /** session-storage-prisma < 8.0.0 drops refreshToken on save. */
  storageKeepsRefreshToken: boolean | null;
  /** Prisma model/delegate name the session storage uses. */
  sessionDelegates: string[];
  prismaProvider: string | null;
  sessionHasRefreshColumns: boolean | null;
  wiredLease: boolean;
  problems: string[];
}

export interface FileChange {
  file: string;
  before: string;
  after: string;
}

export interface CodemodResult {
  appDir: string;
  sites: Site[];
  config: ConfigFinding;
  changes: FileChange[];
  manualSteps: string[];
}
