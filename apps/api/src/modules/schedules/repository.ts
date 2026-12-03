import type pg from "pg";
import { insertRun } from "../runs/repository.js";
import type { NewRun, Target } from "../runs/schemas.js";

interface ScheduleRow {
  id: string;
  prompt_set_id: string;
  api_key_id: string;
  targets: Target[];
  judge: boolean;
  public: boolean;
  interval_minutes: number;
  next_run_at: Date;
}

const toSchedule = (r: ScheduleRow) => ({
  id: Number(r.id),
  promptSetId: Number(r.prompt_set_id),
  targets: r.targets,
  judge: r.judge,
  public: r.public,
  intervalMinutes: r.interval_minutes,
  nextRunAt: r.next_run_at.toISOString(),
});

export class ScheduleRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** Undefined when the prompt set is not the owner's. The first run is due immediately. */
  async create(owner: number, s: NewRun & { intervalMinutes: number }) {
    const { rows } = await this.pool.query<ScheduleRow>(
      `INSERT INTO schedules (api_key_id, prompt_set_id, targets, judge, public, interval_minutes, next_run_at)
       SELECT $1, s.id, $3, $4, $5, $6, now() FROM prompt_sets s WHERE s.id = $2 AND s.api_key_id = $1
       RETURNING id, prompt_set_id, api_key_id, targets, judge, public, interval_minutes, next_run_at`,
      [owner, s.promptSetId, JSON.stringify(s.targets), s.judge, s.public, s.intervalMinutes],
    );
    return rows[0] ? toSchedule(rows[0]) : undefined;
  }

  async list(owner: number, page: { limit: number; offset: number }) {
    const { rows } = await this.pool.query<ScheduleRow>(
      `SELECT id, prompt_set_id, api_key_id, targets, judge, public, interval_minutes, next_run_at
       FROM schedules WHERE api_key_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
      [owner, page.limit, page.offset],
    );
    return rows.map(toSchedule);
  }

  async delete(owner: number, id: number): Promise<boolean> {
    const { rowCount } = await this.pool.query("DELETE FROM schedules WHERE id = $1 AND api_key_id = $2", [id, owner]);
    return rowCount === 1;
  }

  /**
   * Starts a run for every due schedule and moves it to its next slot, in one transaction. SKIP LOCKED lets several
   * workers tick at once without starting the same schedule twice. Missed slots are not replayed.
   */
  async startDue(maxJobsPerRun: number, limit = 10): Promise<number[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<ScheduleRow>(
        `SELECT id, prompt_set_id, api_key_id, targets, judge, public, interval_minutes, next_run_at
         FROM schedules WHERE next_run_at <= now() ORDER BY next_run_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      const started: number[] = [];
      for (const s of rows) {
        const run = await insertRun(
          client,
          Number(s.api_key_id),
          { promptSetId: Number(s.prompt_set_id), targets: s.targets, judge: s.judge, public: s.public },
          Number(s.id),
          maxJobsPerRun,
        );
        if (run && !("tooLarge" in run)) started.push(run.id);
        await client.query(
          "UPDATE schedules SET next_run_at = greatest(next_run_at + make_interval(mins => interval_minutes), now()) WHERE id = $1",
          [s.id],
        );
      }
      await client.query("COMMIT");
      return started;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
