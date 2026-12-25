/**
 * TEST WIRING ONLY (`@platform/returns/testing`, same convention as `@platform/domain-events/testing`): helpers that build a
 * valid accepted return through the same repository the code under test reads. Never imported by production code.
 */
export {
  FIXTURE_ACTOR,
  acceptAll,
  acceptThroughRepository,
  appendInspectionHistory,
  seedAcceptedReturn,
  walkToInspectionCompleted,
} from "./accepted-return-fixture";
export { readNoRefunds, ScriptedPaymentsPort } from "./scripted-payments-port";
export type { AcceptedReturnLine } from "./accepted-return-fixture";
