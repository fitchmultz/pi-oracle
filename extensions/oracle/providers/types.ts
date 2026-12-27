import type { BrowserSession } from "../browser.ts";
import type { DownloadedArtifact, OracleJob, OracleJobPhase } from "../jobs.ts";

export type { DownloadedArtifact };

export interface Conversation {
  chatUrl: string;
  conversationId?: string;
}

export interface ProviderRunContext {
  job: OracleJob;
  session: BrowserSession;
  prompt: string;
  archivePath?: string | undefined;
  artifactsDir: string;
  signal: AbortSignal;
  onPhase: (phase: OracleJobPhase) => Promise<void>;
  onConversation: (info: Conversation) => Promise<void>;
  onArchiveUploaded: () => Promise<void>;
  log: (line: string) => Promise<void>;
}

export interface ProviderRunResult {
  responseText: string;
  chatUrl?: string;
  conversationId?: string | undefined;
  artifacts: DownloadedArtifact[];
  artifactWarnings?: string[];
}

export interface ProviderDriver {
  run: (ctx: ProviderRunContext) => Promise<ProviderRunResult>;
}
