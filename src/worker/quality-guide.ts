// How to review the quality of automated work over a period and what the report looks
// like (Proposal R14.30), as `quality_guide` answers it. It is bundled with the Worker:
// the user's Claude reads the Issues and writes the report in the chat, so the Worker
// runs no AI and schedules nothing. The text is general and names no repository.

import { claudeCodeStep } from "./user-steps.ts";

const method = `Review the Issues of one period by reading them.

1. Get the numbers and the list of closed Issues with \`quality_metrics\`, and the daily
trend with \`view_delivered\` if wanted. While an answer has \`next_cursor\`, call again
with it, and use the last part's numbers and the \`closed\` lists of all parts together.
When the last part's \`complete\` is false, say which numbers are incomplete. Never
estimate.
2. Read every Issue closed in the period with \`issue_read\`: its body and all its
comments. Counts are no conclusion.
3. For each Issue, ask:
- Was the cause followed to the bottom?
- Was the same root cause patched Issue by Issue instead of in its shared place?
- Was a fix reopened?
- Was the symptom fixed, or the cause?
4. Name each pattern repeated across Issues, with how many times it occurred and the
Issue numbers.
5. Separate the problems of the Nibfin flow (stages, gates, retries, delivery and
verification) from the project's own lessons. Suggest that the user write those lessons
into their own role skill \`extend\` file or Proposal. Nibfin does not write them back.
For an \`extend\` file, tell the user the route: ${claudeCodeStep({
  what: "Changing an extend file",
  say: "Open a maintenance pull request in <owner>/<repo> that adds this lesson to " +
    "the <role> extend file.",
  maintenancePr: true,
})} A Proposal kept in Nibfin is edited in the chat with the user's confirmation.`;

const reportFormat = `Write the report in this order:

1. Conclusion.
2. Decisions for the user; say "none" when there are none.
3. Repeated patterns.
4. Numbers, each with its direction against the previous period of the same length.
5. Examples.

Say each point only once, and leave out what worked as it should.`;

export const qualityGuide = { method, report_format: reportFormat };
