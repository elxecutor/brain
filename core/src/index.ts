export { SCHEMA_VERSION, migrations, type Migration } from "./schema.js";
export {
  openBrain,
  brainHome,
  dbPath,
  schemaVersion,
  migrate,
  backup,
  type BrainDb,
  type OpenOptions,
} from "./db.js";
export { digest, shortId, truncate } from "./ids.js";
export {
  upsertTrace,
  stats,
  searchTraces,
  traceIntegrity,
  clip,
  MAX_ASSISTANT,
  MAX_TOOL,
  type TraceInput,
  type StatsReport,
} from "./trace.js";
export {
  importOpencode,
  type ImportOptions,
  type ImportReport,
} from "./import/opencode.js";
export {
  ingestOpencode,
  type IngestOptions,
  type IngestReport,
} from "./import/ingest.js";
export {
  addEngram,
  addCoreEntry,
  addCoreLink,
  attachEngramThread,
  getEngram,
  findEngram,
  findCoreEntry,
  listEngrams,
  setEngramStatus,
  setCoreStatus,
  listCoreEntries,
  manualEvidenceTrace,
  normalizeClaim,
  type EngramInput,
  type EngramRow,
  type CoreInput,
} from "./memory.js";
export {
  createThread,
  findThread,
  linkThread,
  listThreads,
  requireThread,
  slugify,
  threadContext,
  updateThread,
  type ThreadInput,
  type ThreadPatch,
  type ThreadRow,
  type ThreadContext,
} from "./threads.js";
export {
  createDecision,
  findDecision,
  listDecisions,
  reverseDecision,
  type DecisionInput,
  type DecisionRow,
} from "./decisions.js";
export {
  buildBriefing,
  type Briefing,
  type BriefingOptions,
} from "./briefing.js";
export {
  atomicWrite,
  commitVault,
  initVault,
  listMarkdown,
  openVault,
  parseMarkdown,
  readMarkdown,
  vaultPath,
  writeMarkdown,
  type Vault,
  type VaultFields,
  type VaultScalar,
  type VaultValue,
} from "./vault.js";
export {
  readVaultRecords,
  reindexFromVault,
  vaultDrift,
  type CoreRecord,
  type DecisionRecord,
  type DriftReport,
  type EngramRecord,
  type ReindexReport,
  type ThreadRecord,
  type VaultRecords,
} from "./reindex.js";
export {
  extractRules,
  ruleHits,
  type ExtractOptions,
  type ExtractReport,
  type RuleHit,
} from "./extract.js";
export {
  extractLlm,
  type LlmExtractOptions,
  type LlmExtractReport,
  type LlmFact,
  type LlmQuestion,
} from "./extract-llm.js";
export {
  consolidateDedupe,
  type ConsolidateOptions,
  type ConsolidateReport,
  type MergeGroup,
} from "./consolidate.js";
export {
  coreEntriesForEngram,
  proposeCore,
  syncCore,
  type CoreProposal,
  type CoreSyncReport,
} from "./coresync.js";
export {
  acceptEntityCandidate,
  entityPairScore,
  findCandidate,
  generateEntityCandidates,
  listEntityCandidates,
  rejectEntityCandidate,
  type CandidateReport,
  type CandidateRow,
  type CandidateView,
} from "./candidates.js";
export {
  addEntityAlias,
  createEntity,
  entityAliases,
  entityEngrams,
  entityMentions,
  findEntity,
  getEntity,
  linkEngramEntity,
  listEntities,
  mergeEntity,
  normalizeEntity,
  resolveEntity,
  scanEntityMentions,
  unmergeEntity,
  writeEntityVault,
  type EntityAliasRow,
  type EntityMentionRow,
  type EntityRow,
} from "./entities.js";
export {
  answerQuestion,
  dismissQuestion,
  findQuestion,
  listQuestions,
  resolveQuestion,
  type AnswerResult,
  type QuestionResolution,
  type QuestionRow,
} from "./questions.js";
export { searchEngrams, searchMemory, type MemoryHit, type SearchKind } from "./search.js";
export { hybridSearch, indexVectors } from "./hybrid.js";
export { recordFeedback, type Feedback } from "./retrieval-store.js";
export { traverse } from "./relations.js";
export {
  activeSpoolPath,
  appendSpool,
  finalizeSpool,
  replaySpool,
  spoolDir,
  spoolFiles,
  type ReplayResult,
  type SpoolRecord,
} from "./spool.js";
export {
  reviewQueue,
  type ReviewCandidate,
  type ReviewDispute,
  type ReviewKind,
  type ReviewQuestion,
  type ReviewReport,
} from "./review.js";
