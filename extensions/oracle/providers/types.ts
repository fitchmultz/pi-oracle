import type { BrowserSession } from "../browser.ts";
import type { OracleJob, OracleJobPhase } from "../jobs.ts";

export interface DownloadedArtifact {
  name: string;
  path: string;
  bytes: number;
  sha256: string;
}

export interface ProviderRunContext {
  job: OracleJob;
  session: BrowserSession;
  prompt: string;
  archivePath?: string;
  artifactsDir: string;
  signal: AbortSignal;
  onPhase: (phase: OracleJobPhase) => Promise<void>;
  onConversation: (info: { chatUrl: string; conversationId?: string }) => Promise<void>;
  onArchiveUploaded: () => Promise<void>;
  log: (line: string) => Promise<void>;
}

export interface ProviderRunResult {
  responseText: string;
  chatUrl?: string;
  conversationId?: string;
  artifacts: DownloadedArtifact[];
  artifactWarnings?: string[];
}

export interface ProviderDriver {
  run: (ctx: ProviderRunContext) => Promise<ProviderRunResult>;
}
