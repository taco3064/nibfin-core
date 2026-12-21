import assert from "node:assert/strict";
import { test } from "node:test";
import * as keys from "./keys.ts";
import type { JobRecord } from "./queue.ts";

const record = { endedAt: 42 } as JobRecord;
const upToColon = (key: string) => key.slice(0, key.indexOf(":") + 1);

test("every key keeps its stored text", () => {
  assert.equal(keys.alertPrefix, "alert:");
  assert.equal(keys.repoAlerts("Own/Repo"), "alert:own/repo:");
  assert.equal(keys.alertNumberPrefix("Own/Repo", 7), "alert:own/repo:7:");
  assert.equal(keys.alertKey("Own/Repo", 7, "none"), "alert:own/repo:7:none");
  assert.equal(keys.jobPrefix, "job:");
  assert.equal(keys.jobKey("x"), "job:x");
  assert.equal(keys.seqKey, "meta:seq");
  assert.equal(keys.botKey, "meta:bot");
  assert.equal(keys.suspendedKey, "meta:suspended");
  assert.equal(keys.stopPrefix("7:box"), "stop:7:box:");
  assert.equal(keys.stopKey("7:box", "x"), "stop:7:box:x");
  assert.equal(keys.recordPrefix, "rec:");
  assert.equal(keys.recordKey(record, "x"), "rec:000000000000042:x");
  assert.equal(keys.commandPrefix, "cmd:");
  assert.equal(keys.commandKey("x"), "cmd:x");
  assert.equal(keys.commandHostPrefix("7:box"), "cmdhost:7:box:");
  assert.equal(keys.commandHostKey("7:box", "x"), "cmdhost:7:box:x");
  assert.equal(keys.commandTimePrefix, "cmdtime:");
  assert.equal(keys.commandTimeKey(42, "x"), "cmdtime:000000000000042:x");
  assert.deepEqual(keys.commandTimesUntil(42),
    { start: "cmdtime:", end: "cmdtime:000000000000043" });
  assert.equal(keys.commandOfTimeKey("cmdtime:000000000000042:x-y"), "x-y");
  assert.equal(keys.commandsIndexedKey, "meta:commands-indexed");
  assert.equal(keys.hostPrefix, "host:");
  assert.equal(keys.hostKey("7:box"), "host:7:box");
  assert.equal(keys.keyIndex("ab"), "key:ab");
  assert.equal(keys.codePrefix, "code:");
  assert.equal(keys.codeKey("ab"), "code:ab");
  assert.equal(keys.repoPrefix, "repo:");
  assert.equal(keys.repoRegistrants("Own/Repo"), "repo:own/repo:");
  assert.equal(keys.repoKey("Own/Repo", 7), "repo:own/repo:7");
  assert.equal(keys.userRepoPrefix(7), "reg:7:");
  assert.equal(keys.userRepoKey(7, "Own/Repo"), "reg:7:own/repo");
  assert.equal(keys.lineLimitPrefix, "linelimit:");
  assert.equal(keys.lineLimitKey("Own/Repo"), "linelimit:own/repo");
  assert.equal(keys.limitPrefix, "limit:");
  assert.equal(keys.limitKey("Own/Repo"), "limit:own/repo");
  assert.equal(keys.duePrefix, "due:");
  assert.equal(keys.dueKey(42, "Own/Repo"), "due:000000000000042:own/repo");
  assert.deepEqual(keys.dueRange(42),
    { start: "due:", end: "due:000000000000043" });
  assert.deepEqual(keys.recordsBetween(42, 43),
    { start: "rec:000000000000042", end: "rec:000000000000043" });
  assert.deepEqual(keys.recordsBetween(42),
    { start: "rec:000000000000042", end: "rec;" });
  assert.equal(keys.projectPrefix, "project:");
  assert.equal(keys.projectKey("p"), "project:p");
  assert.equal(keys.projectRepoKey(5), "projrepo:5");
  assert.equal(keys.versionPrefix("p"), "pver:p:");
  assert.equal(keys.versionKey("p", 7), "pver:p:0000000007");
  assert.equal(keys.manifestPrefix, "pman:");
  assert.equal(keys.manifestKey("p", 7), "pman:p:7");
  assert.equal(keys.sectionPrefix, "psec:");
  assert.equal(keys.sectionKey("p", "ab"), "psec:p:ab");
  assert.equal(keys.stagingKey("p"), "pstage:p");
  assert.equal(keys.partPrefix, "ppart:");
  assert.equal(keys.partKey("p", 7), "ppart:p:7");
  assert.equal(keys.countedKey, "meta:counted");
  assert.equal(keys.countKey("2026-12-10", 42), "count:2026-12-10:42");
  assert.deepEqual(keys.countRange("2026-12-01", "2026-12-10"),
    { start: "count:2026-12-01", end: "count:2026-12-10;" });
  assert.equal(keys.totalKey("2026-12-10"), "total:2026-12-10");
  assert.deepEqual(keys.totalRange("2026-12-01", "2026-12-10"),
    { start: "total:2026-12-01", end: "total:2026-12-10;" });
  assert.equal(keys.expiredKey, "meta:expired");
  assert.equal(keys.diagPrefix, "diag:");
  assert.equal(keys.diagKey("Own/Repo"), "diag:own/repo");
  assert.equal(keys.diagUserPrefix(7), "diagu:7:");
  assert.equal(keys.diagUserKey(7, "Own/Repo"), "diagu:7:own/repo");
});

test("no prefix or fixed key starts another", () => {
  // One entry for each namespace, with the exports that build keys in it.
  const namespaces: Array<[string, string[]]> = [
    [keys.alertPrefix, ["alertPrefix", "repoAlerts", "alertNumberPrefix", "alertKey"]],
    [keys.jobPrefix, ["jobPrefix", "jobKey"]],
    [keys.seqKey, ["seqKey"]],
    [keys.botKey, ["botKey"]],
    [keys.suspendedKey, ["suspendedKey"]],
    [upToColon(keys.stopPrefix("h")), ["stopPrefix", "stopKey"]],
    [upToColon(keys.recordKey(record, "x")),
      ["recordPrefix", "recordKey", "recordsBetween"]],
    [keys.countedKey, ["countedKey"]],
    [keys.projectPrefix, ["projectPrefix", "projectKey"]],
    [upToColon(keys.projectRepoKey(1)), ["projectRepoKey"]],
    [upToColon(keys.versionPrefix("p")), ["versionPrefix", "versionKey"]],
    [keys.manifestPrefix, ["manifestPrefix", "manifestKey"]],
    [keys.sectionPrefix, ["sectionPrefix", "sectionKey"]],
    [upToColon(keys.stagingKey("p")), ["stagingKey"]],
    [keys.partPrefix, ["partPrefix", "partKey"]],
    [keys.expiredKey, ["expiredKey"]],
    [upToColon(keys.countKey("d", 1)), ["countKey", "countRange"]],
    [upToColon(keys.totalKey("d")), ["totalKey", "totalRange"]],
    [keys.hostPrefix, ["hostPrefix", "hostKey"]],
    [keys.commandPrefix, ["commandPrefix", "commandKey"]],
    [upToColon(keys.commandHostPrefix("h")),
      ["commandHostPrefix", "commandHostKey"]],
    [keys.commandTimePrefix,
      ["commandTimePrefix", "commandTimeKey", "commandTimesUntil", "commandOfTimeKey"]],
    [keys.commandsIndexedKey, ["commandsIndexedKey"]],
    [keys.keyIndex(""), ["keyIndex"]],
    [keys.codePrefix, ["codePrefix", "codeKey"]],
    [keys.repoPrefix, ["repoPrefix", "repoKey", "repoRegistrants"]],
    [upToColon(keys.userRepoPrefix(7)), ["userRepoPrefix", "userRepoKey"]],
    [keys.lineLimitPrefix, ["lineLimitPrefix", "lineLimitKey"]],
    [keys.limitPrefix, ["limitPrefix", "limitKey"]],
    [keys.duePrefix, ["duePrefix", "dueKey", "dueRange"]],
    [keys.diagPrefix, ["diagPrefix", "diagKey"]],
    [upToColon(keys.diagUserPrefix(7)), ["diagUserPrefix", "diagUserKey"]],
  ];
  // A new export must be listed above, so that its text is compared too.
  assert.deepEqual(
    namespaces.flatMap(([, names]) => names).sort(),
    Object.keys(keys).sort(),
  );
  for (const [i, [one]] of namespaces.entries()) {
    for (const [j, [other]] of namespaces.entries()) {
      assert.ok(i === j || !other.startsWith(one), `${one} starts ${other}`);
    }
  }
});
