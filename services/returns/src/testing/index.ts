/**
 * TEST WIRING ONLY (`@platform/returns/testing`, same convention as `@platform/domain-events/testing`): helpers that build a
 * valid accepted return through the same repository the code under test reads. Never imported by production code.
 */
export {
  FIXTURE_ACTOR,
  acceptAll,
  acceptThroughRepository,
  seedAcceptedReturn,
  walkToInspectionCompleted,
} from "./accepted-return-fixture";
export type { AcceptedReturnLine } from "./accepted-return-fixture";
