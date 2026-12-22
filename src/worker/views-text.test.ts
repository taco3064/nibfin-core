// The station count of the person view: the user's own online stations.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ownStations } from "./views-text.ts";
import type { Status } from "./views.ts";

const emptyStatus: Status = {
  hosts: [],
  shared: { total: 0, busy: 0 },
  verification: { total: 0, busy: 0 },
  queued: 0,
  running: 0,
  jobs: [],
  records: [],
  diagnostics: [],
};

const station = (name: string, login: string, total: number, busy: number) => ({
  name,
  login,
  online: true,
  slots: { claude: total },
  verification: 0,
  shared: { total, busy },
  busy,
});

describe("own stations", () => {
  it("counts a station serving two installations once", () => {
    const first = { ...emptyStatus, hosts: [station("box", "ann", 3, 1)] };
    const second = {
      ...emptyStatus,
      hosts: [
        station("box", "ann", 3, 2),
        { ...station("off", "ann", 4, 0), online: false },
      ],
    };
    assert.deepEqual(
      ownStations([first, second], "Ann"), { count: 1, total: 3, busy: 3 });
  });

  it("counts each of the user's online stations", () => {
    const status = {
      ...emptyStatus,
      hosts: [station("box", "ann", 3, 1), station("rig", "ann", 2, 2),
        station("other", "bob", 9, 9)],
    };
    assert.deepEqual(ownStations([status], "ann"), { count: 2, total: 5, busy: 3 });
  });
});
