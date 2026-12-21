import assert from "node:assert/strict";
import { test } from "node:test";
import { loginCommentKey } from "./agent.ts";
import { deliverBlockedCommentKey } from "./deliver.ts";
import { reviewCommentKey } from "./deliver-eligibility.ts";
import * as stages from "./index.ts";
import { pendingCommentKey } from "./repair-record.ts";
import { deliveredCommentKey, reviewBlockedCommentKey } from "./review-scope.ts";
import { shapeBlockedCommentKey } from "./shape-publish.ts";
import { shapeCommentKey } from "./shape-sources.ts";
import { shapeWrongCommentKey } from "./shape-wrong.ts";

test("the stages module exports its public API", () => {
  assert.deepEqual(Object.keys(stages).toSorted(), [
    "NoProgressError",
    "PersonAskedError",
    "StageError",
    "asksForFix",
    "closedAsDelivered",
    "currentReview",
    "defaultStageDeps",
    "describeFailure",
    "describeStage",
    "isDeliveryStage",
    "pendingChoice",
    "positiveInteger",
    "readApprovalWait",
    "readChoice",
    "readConfigInvalidRepair",
    "readFinishContext",
    "readJobContext",
    "readNextAction",
    "readPendingReport",
    "readRepairNeed",
    "readRepo",
    "requestPerson",
    "required",
    "runDeliverStage",
    "runFinishStage",
    "runRepair",
    "runRepairStage",
    "runReviewStage",
    "runScopeStage",
    "runShapeStage",
    "shapeNextAction",
    "systemClock",
  ]);
  assert.deepEqual(
    [
      shapeCommentKey,
      shapeBlockedCommentKey,
      loginCommentKey,
      deliverBlockedCommentKey,
      reviewCommentKey,
      reviewBlockedCommentKey,
      deliveredCommentKey,
      shapeWrongCommentKey,
      pendingCommentKey,
    ],
    [
      "shape",
      "shape-blocked",
      "agent-login",
      "deliver-blocked",
      "review",
      "review-blocked",
      "delivered",
      "shape-wrong",
      "pending",
    ],
  );
});
