import type pg from "pg";
import type { NewPromptSet } from "./schemas.js";

interface SetRow {
  id: string;
  name: string;
  prompt_count: number;
  created_at: Date;
}
interface PromptRow {
  position: number;
  input: string;
  reference: string | null;
}

const toSet = (r: SetRow) => ({ id: Number(r.id), name: r.name, promptCount: r.prompt_count, createdAt: r.created_at.toISOString() });

export class PromptSetRepository {
  constructor(private readonly pool: pg.Pool) {}

  /** Creates the set and its prompts in one transaction. */
  async create(owner: number, set: NewPromptSet): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ id: string }>("INSERT INTO prompt_sets (api_key_id, name) VALUES ($1, $2) RETURNING id", [
        owner,
        set.name,
      ]);
      const id = rows[0]!.id;
      await client.query(
        `INSERT INTO prompts (prompt_set_id, position, input, reference)
         SELECT $1, e.ordinality, e.value ->> 'input', e.value ->> 'reference'
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS e(value, ordinality)`,
        [id, JSON.stringify(set.prompts)],
      );
      await client.query("COMMIT");
      return Number(id);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async list(owner: number, page: { limit: number; offset: number }) {
    const { rows } = await this.pool.query<SetRow>(
      `SELECT s.id, s.name, s.created_at, (SELECT count(*)::int FROM prompts p WHERE p.prompt_set_id = s.id) AS prompt_count
       FROM prompt_sets s WHERE s.api_key_id = $1 ORDER BY s.id DESC LIMIT $2 OFFSET $3`,
      [owner, page.limit, page.offset],
    );
    return rows.map(toSet);
  }

  /** The set with its prompts, or undefined if it does not exist or belongs to another key. */
  async get(owner: number, id: number) {
    const { rows } = await this.pool.query<SetRow>(
      `SELECT s.id, s.name, s.created_at, (SELECT count(*)::int FROM prompts p WHERE p.prompt_set_id = s.id) AS prompt_count
       FROM prompt_sets s WHERE s.id = $1 AND s.api_key_id = $2`,
      [id, owner],
    );
    if (!rows[0]) return undefined;
    const prompts = await this.pool.query<PromptRow>(
      "SELECT position, input, reference FROM prompts WHERE prompt_set_id = $1 ORDER BY position",
      [id],
    );
    return { ...toSet(rows[0]), prompts: prompts.rows };
  }
}
