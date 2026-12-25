/**
 * @detektive/engine/prototypes — Archived experimental review strategies from
 * ReviewBench ablation studies (diff-single-pass, context-packed, fact-check,
 * adversarial critic, invariant/behavioral lenses, multi-specialist reranker).
 *
 * Production reviews use the single canonical Dual-Seat + Second-Look + 3-State
 * Verifier pipeline exported from `@detektive/engine`.
 */
export {
  buildDeterministicContextPack,
  renderContextPack,
  type BuildContextPackOptions,
  type DeterministicContextPack,
  type FileContextExcerpt,
  type SymbolReferenceExcerpt,
} from './context-pack.js';
export {
  buildAdversarialVerifierPrompt,
  buildAgenticFinderPrompt,
  buildBehavioralDiffPrompt,
  buildContextPackedFinderPrompt,
  buildFactCheckVerifierPrompt,
  buildGlobalRerankPrompt,
  buildInvariantLensPrompt,
  buildSinglePassPrompt,
  buildSpecialistPrompt,
  type SpecialistLens,
} from './prompts.js';
export {
  isPrototypeStrategy,
  PROTOTYPE_STRATEGIES,
  PrototypeVerifierResponseSchema,
  PrototypeVerifierVerdictSchema,
  runPrototypeStrategy,
  type PrototypeReviewOptions,
  type PrototypeReviewOutput,
  type PrototypeStrategyName,
  type PrototypeVerifierResponse,
  type PrototypeVerifierVerdict,
} from './strategies.js';
