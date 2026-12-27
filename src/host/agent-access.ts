// What one connection may run on this station now. A connection of the station owner's
// runs every job. A hosting connection runs verification stages only, until its Worker
// answers that the station is limited to repositories of that customer and may run their
// agent jobs. The answer is kept in memory for the current socket alone, so that no
// setting can give a station agent jobs and no stored answer outlives the Worker's.
//
// An agent job uses the login of the system user who runs the station, so one system
// user holds one customer's login (Proposal R5.100): beside any other connection of the
// station, the agent jobs of such a connection are refused.
import type { HostJob } from "./job.ts";
import { kindOf } from "./podman.ts";
import { type HostSettings, isHosting } from "./settings.ts";

/** The code for agent jobs refused because the station's login would be shared. */
export const loginShared = "HOST_LOGIN_SHARED";

export class AgentAccess {
  readonly #hosting: boolean;
  /** Whether this is the only connection of the station. */
  readonly #sole: boolean;
  /** Whether the Worker has answered on the current socket. */
  #answered = false;

  constructor(settings: HostSettings, connection?: string) {
    this.#hosting = isHosting(settings, connection);
    this.#sole = settings.connections.length === 1;
  }

  /**
   * Takes the Worker's answer; only `true` is one, and only a hosting connection needs
   * it. Returns whether this is the socket's first answer and it meets a shared login.
   */
  answer(agentJobs: boolean): boolean {
    if (!agentJobs || !this.#hosting || this.#answered) {
      return false;
    }
    this.#answered = true;
    return !this.#sole;
  }

  /** The socket the answer came on is gone. */
  forget(): void {
    this.#answered = false;
  }

  /** Whether the Worker is told that this connection takes verification stages only. */
  get verifyOnly(): boolean {
    return this.#hosting && !this.#answered;
  }

  /** Whether agent places and providers are declared, and agent jobs may start. */
  get agents(): boolean {
    return !this.#hosting || (this.#answered && this.#sole);
  }

  /** Why the connection's agent jobs are refused now, if they are. */
  get code(): typeof loginShared | undefined {
    return this.#answered && !this.#sole ? loginShared : undefined;
  }

  /** Why the new job `job` is not run, or `undefined` when it is. */
  refusal(job: HostJob): "JOB_INVALID" | typeof loginShared | undefined {
    if (this.verifyOnly) {
      return job.verifyStage === undefined ? "JOB_INVALID" : undefined;
    }
    return kindOf(job) === "agent" ? this.code : undefined;
  }
}
