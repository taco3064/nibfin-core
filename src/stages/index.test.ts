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
import { deliverRunName } from "./writer-guard.ts";

test("the stages module exports its public API", () => {
  assert.deepEqual(Object.keys(stages).toSorted(), [
    "NoProgressError",
    "StageError",
    "closedAsDelivered",
    "currentReview",
    "defaultStageDeps",
    "describeFailure",
    "describeStage",
    "isDeliveryStage",
    "isWait",
    "pendingChoice",
    "positiveInteger",
    "readApprovalWait",
    "readChoice",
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
    "runUrl",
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
  assert.equal(
    deliverRunName({ owner: "acme", repo: "app" }, 7),
    "Nibfin · acme/app#7 · deliver",
  );
});
