import type { AgentAttachment, QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import type { DaemonDatabase, ReadSql, SchemaModule, WriteSql } from "../../../database/index.js";
import type { AgentPromptSource } from "../envelope.js";
import {
  MAX_AGENT_QUEUE_DEPTH,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
  type EnqueueStoreResult,
  type PersistedQueuedMessage,
  type PromoteStoreResult,
  type QueuedMessageState,
  type QueuedMessageUrgency,
  type WithdrawStoreResult,
} from "../store.js";
import { assertValidRecipientId, cloneQueuedMessage } from "./queue-state.js";

const LEGACY_ITEMS = "agent_message_queue_items";
const GUARDED_ITEMS = "agent_message_queue_guarded_items";
const ITEM_TABLES = [LEGACY_ITEMS, GUARDED_ITEMS] as const;
const ALL_ITEMS = "agent_message_queue_all_items";

const LEGACY_COLUMNS =
  "recipient_id, id_json, seq, enqueued_at, text_json, attachments_json, source_json, " +
  "session_mode_json, provider_switch_json, unarchive, clear_pending_permissions, urgency, held, " +
  "state, dispatch_attempted_at, fingerprint_json";
const BINDING_COLUMN = "expected_workspace_id_json";
// A v1 insert-before can use a sequence reserved by a parked guarded row.
const ORDER_BY_SEQUENCE = `seq ASC, ${BINDING_COLUMN} IS NOT NULL ASC`;

/**
 * Tables of the agent message queue store.
 *
 * `agent_message_queue_recipients` holds the monotonic `next_seq` counter per recipient so
 * sequence numbers never regress across withdrawals, removals, clears, or daemon restarts.
 *
 * Both queue tables JSON-encode caller-supplied strings such as IDs, workspace bindings,
 * and text. `node:sqlite` truncates raw `TEXT` at NUL and replaces lone surrogates during
 * UTF-8 conversion.
 */
const ITEM_FIELDS = `
  recipient_id TEXT NOT NULL REFERENCES agent_message_queue_recipients (recipient_id) ON DELETE CASCADE,
  id_json TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  enqueued_at TEXT NOT NULL,
  text_json TEXT NOT NULL,
  attachments_json TEXT NOT NULL,
  source_json TEXT,
  session_mode_json TEXT,
  provider_switch_json TEXT,
  unarchive INTEGER NOT NULL CHECK (unarchive IN (0, 1)),
  clear_pending_permissions INTEGER NOT NULL CHECK (clear_pending_permissions IN (0, 1)),
  urgency TEXT CHECK (urgency IS NULL OR urgency IN ('steer', 'interrupt')),
  held INTEGER NOT NULL CHECK (held IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('queued', 'dispatching')),
  dispatch_attempted_at TEXT,
  fingerprint_json TEXT`;

const ITEM_KEYS = `
  PRIMARY KEY (recipient_id, id_json),
  UNIQUE (recipient_id, seq)
`;

const SCHEMA_V1 = `
CREATE TABLE agent_message_queue_recipients (
  recipient_id TEXT PRIMARY KEY,
  next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
);

CREATE TABLE ${LEGACY_ITEMS} (
  ${ITEM_FIELDS},
  ${ITEM_KEYS}
);
`;

// Version 1 issues SQL directly against LEGACY_ITEMS. Leave guarded payloads and their
// metadata entirely outside that table, including for a connection that is already open.
const SCHEMA_V2 = `
CREATE TABLE ${GUARDED_ITEMS} (
  ${ITEM_FIELDS},
  ${BINDING_COLUMN} TEXT NOT NULL,
  CHECK (unarchive = 0),
  ${ITEM_KEYS}
);

CREATE VIEW ${ALL_ITEMS} AS
  SELECT ${LEGACY_COLUMNS}, NULL AS ${BINDING_COLUMN} FROM ${LEGACY_ITEMS}
  UNION ALL
  SELECT ${LEGACY_COLUMNS}, ${BINDING_COLUMN} FROM ${GUARDED_ITEMS};

-- An older daemon cannot look up a parked guarded ID before inserting a legacy row.
CREATE TRIGGER agent_message_queue_preserve_guarded_id
BEFORE INSERT ON ${LEGACY_ITEMS}
WHEN EXISTS (
  SELECT 1 FROM ${GUARDED_ITEMS}
  WHERE recipient_id = NEW.recipient_id AND id_json = NEW.id_json
)
BEGIN
  SELECT RAISE(ABORT, 'agent_request_key_conflict');
END;
`;

// Persist uncertainty in the same transaction as dispatch, before the SDK sees any text.
const SCHEMA_V3 = `
ALTER TABLE ${LEGACY_ITEMS} ADD COLUMN uncertain_steer INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ${GUARDED_ITEMS} ADD COLUMN uncertain_steer INTEGER NOT NULL DEFAULT 0;
DROP VIEW ${ALL_ITEMS};
CREATE VIEW ${ALL_ITEMS} AS
  SELECT ${LEGACY_COLUMNS}, NULL AS ${BINDING_COLUMN}, uncertain_steer FROM ${LEGACY_ITEMS}
  UNION ALL
  SELECT ${LEGACY_COLUMNS}, ${BINDING_COLUMN}, uncertain_steer FROM ${GUARDED_ITEMS};
`;

/** The agent message queue store's schema in the daemon database. */
export const agentMessageQueueSchema: SchemaModule = {
  name: "agent_message_queues",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    { up: (sql) => sql.exec(SCHEMA_V2) },
    { up: (sql) => sql.exec(SCHEMA_V3) },
  ],
};

interface QueueItemRow {
  recipient_id: string;
  id_json: string;
  seq: number;
  enqueued_at: string;
  text_json: string;
  attachments_json: string;
  source_json: string | null;
  session_mode_json: string | null;
  provider_switch_json: string | null;
  unarchive: number;
  clear_pending_permissions: number;
  urgency: QueuedMessageUrgency | null;
  held: number;
  state: QueuedMessageState;
  dispatch_attempted_at: string | null;
  uncertain_steer: number;
  fingerprint_json: string | null;
  expected_workspace_id_json: string | null;
}

function itemTable(bound: boolean): (typeof ITEM_TABLES)[number] {
  return bound ? GUARDED_ITEMS : LEGACY_ITEMS;
}

function recipientRows(sql: ReadSql, recipientId: string): QueueItemRow[] {
  return sql.all<QueueItemRow>(
    `SELECT * FROM ${ALL_ITEMS} WHERE recipient_id = ? ORDER BY ${ORDER_BY_SEQUENCE}`,
    recipientId,
  );
}

function findItem(sql: ReadSql, recipientId: string, messageId: string): QueueItemRow | undefined {
  return sql.get<QueueItemRow>(
    `SELECT * FROM ${ALL_ITEMS} WHERE recipient_id = ? AND id_json = ?`,
    recipientId,
    encodeText(messageId),
  );
}

function encodeText(value: string): string {
  return JSON.stringify(value);
}

function decodeText(value: string): string {
  return JSON.parse(value) as string;
}

function deserializeRow(row: QueueItemRow): PersistedQueuedMessage {
  const record: PersistedQueuedMessage = {
    id: decodeText(row.id_json),
    recipientId: row.recipient_id,
    seq: row.seq,
    enqueuedAt: row.enqueued_at,
    text: decodeText(row.text_json),
    attachments: JSON.parse(row.attachments_json) as AgentAttachment[],
    source: row.source_json === null ? null : (JSON.parse(row.source_json) as AgentPromptSource),
    unarchive: row.unarchive === 1,
    clearPendingPermissions: row.clear_pending_permissions === 1,
    urgency: row.urgency,
    held: row.held === 1,
    state: row.state,
  };
  if (row.session_mode_json !== null) {
    record.sessionMode = decodeText(row.session_mode_json);
  }
  if (row.provider_switch_json !== null) {
    record.providerSwitch = JSON.parse(row.provider_switch_json) as QueuedProviderSwitch;
  }
  if (row.uncertain_steer) record.uncertainSteer = true;
  if (row.dispatch_attempted_at !== null) {
    record.dispatchAttemptedAt = row.dispatch_attempted_at;
  }
  if (row.fingerprint_json !== null) {
    record.fingerprint = decodeText(row.fingerprint_json);
  }
  if (row.expected_workspace_id_json !== null) {
    record.expectedWorkspaceId = decodeText(row.expected_workspace_id_json);
  }
  return record;
}

function allocateSequence(input: {
  sql: WriteSql;
  recipientId: string;
  insertBeforeId: string | undefined;
}): { seq: number; nextSeq: number } {
  const { sql, recipientId, insertBeforeId } = input;
  const recipientRow = sql.get<{ next_seq: number }>(
    "SELECT next_seq FROM agent_message_queue_recipients WHERE recipient_id = ?",
    recipientId,
  );
  const currentNextSeq = recipientRow?.next_seq ?? 1;
  if (insertBeforeId === undefined) {
    return { seq: currentNextSeq, nextSeq: currentNextSeq + 1 };
  }

  const rows = sql.all<Pick<QueueItemRow, "id_json" | "seq" | "expected_workspace_id_json">>(
    `SELECT id_json, seq, ${BINDING_COLUMN} FROM ${ALL_ITEMS} WHERE recipient_id = ?
     ORDER BY ${ORDER_BY_SEQUENCE}`,
    recipientId,
  );
  const targetId = encodeText(insertBeforeId);
  const targetIndex = rows.findIndex((row) => row.id_json === targetId);
  const target = rows[targetIndex];
  if (!target) return { seq: currentNextSeq, nextSeq: currentNextSeq + 1 };

  // A downgrade can leave cross-table ties. Keep rows before the target in their
  // merged order and make space in both tables before inserting.
  const seq = Math.max(target.seq, (rows[targetIndex - 1]?.seq ?? 0) + 1);
  let previousSeq = seq;
  const shifts = rows.slice(targetIndex).map((item) => {
    const nextSeq = Math.max(item.seq, previousSeq + 1);
    previousSeq = nextSeq;
    return { item, nextSeq };
  });
  // Shift in descending seq order so UNIQUE (recipient_id, seq) holds in each table.
  for (const { item, nextSeq } of shifts.toReversed()) {
    if (item.seq === nextSeq) continue;
    const table = itemTable(item.expected_workspace_id_json !== null);
    sql.run(
      `UPDATE ${table} SET seq = ? WHERE recipient_id = ? AND id_json = ?`,
      nextSeq,
      recipientId,
      item.id_json,
    );
  }
  return { seq, nextSeq: Math.max(currentNextSeq + 1, previousSeq + 1) };
}

function buildInsertedRecord(input: {
  message: EnqueueStoreInput;
  seq: number;
}): PersistedQueuedMessage {
  const { message, seq } = input;
  const record: PersistedQueuedMessage = {
    id: message.id,
    recipientId: message.recipientId,
    seq,
    enqueuedAt: message.enqueuedAt,
    text: message.text,
    attachments: structuredClone(message.attachments),
    source: message.source ? structuredClone(message.source) : null,
    unarchive: message.expectedWorkspaceId === undefined && message.unarchive,
    clearPendingPermissions: message.clearPendingPermissions,
    urgency: message.urgency,
    held: message.held,
    state: "queued",
  };
  if (message.sessionMode !== undefined) {
    record.sessionMode = message.sessionMode;
  }
  if (message.providerSwitch !== undefined) {
    record.providerSwitch = structuredClone(message.providerSwitch);
  }
  if (message.fingerprint !== undefined) {
    record.fingerprint = message.fingerprint;
  }
  if (message.expectedWorkspaceId !== undefined) {
    record.expectedWorkspaceId = message.expectedWorkspaceId;
  }
  return record;
}

function insertQueueRow(input: { sql: WriteSql; record: PersistedQueuedMessage }): void {
  const { sql, record } = input;
  const binding = record.expectedWorkspaceId;
  const table = itemTable(binding !== undefined);
  const columns = binding === undefined ? LEGACY_COLUMNS : `${LEGACY_COLUMNS}, ${BINDING_COLUMN}`;
  const boundValues = binding === undefined ? [] : [encodeText(binding)];
  sql.run(
    `INSERT INTO ${table} (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${binding === undefined ? "" : ", ?"})`,
    record.recipientId,
    encodeText(record.id),
    record.seq,
    record.enqueuedAt,
    encodeText(record.text),
    JSON.stringify(record.attachments),
    record.source === null ? null : JSON.stringify(record.source),
    record.sessionMode === undefined ? null : encodeText(record.sessionMode),
    record.providerSwitch === undefined ? null : JSON.stringify(record.providerSwitch),
    record.unarchive ? 1 : 0,
    record.clearPendingPermissions ? 1 : 0,
    record.urgency,
    record.held ? 1 : 0,
    record.state,
    null,
    record.fingerprint === undefined ? null : encodeText(record.fingerprint),
    ...boundValues,
  );
}

function enqueueInTransaction(input: {
  sql: WriteSql;
  message: EnqueueStoreInput;
}): EnqueueStoreResult {
  const { sql, message } = input;
  const existingRow = findItem(sql, message.recipientId, message.id);
  if (existingRow) {
    const existing = deserializeRow(existingRow);
    if (
      existing.fingerprint !== message.fingerprint ||
      existing.expectedWorkspaceId !== message.expectedWorkspaceId
    ) {
      return { status: "conflict" };
    }
    return { status: "duplicate", record: existing };
  }

  const countRow = sql.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${ALL_ITEMS} WHERE recipient_id = ?`,
    message.recipientId,
  );
  if ((countRow?.count ?? 0) >= MAX_AGENT_QUEUE_DEPTH) {
    return { status: "full", limit: MAX_AGENT_QUEUE_DEPTH };
  }

  const { seq, nextSeq } = allocateSequence({
    sql,
    recipientId: message.recipientId,
    insertBeforeId: message.insertBeforeId,
  });

  sql.run(
    "INSERT INTO agent_message_queue_recipients (recipient_id, next_seq) VALUES (?, ?) " +
      "ON CONFLICT (recipient_id) DO UPDATE SET next_seq = excluded.next_seq",
    message.recipientId,
    nextSeq,
  );

  const record = buildInsertedRecord({ message, seq });
  insertQueueRow({ sql, record });
  return { status: "inserted", record };
}

/**
 * Durable SQLite `AgentMessageQueueStore` backed by the daemon database.
 * Open the database with `agentMessageQueueSchema`.
 */
export function createSqliteAgentMessageQueueStore(
  database: DaemonDatabase,
): AgentMessageQueueStore {
  return {
    async listAll(): Promise<PersistedQueuedMessage[]> {
      return database.read((sql) =>
        sql
          .all<QueueItemRow>(
            `SELECT * FROM ${ALL_ITEMS} ORDER BY recipient_id ASC, ${ORDER_BY_SEQUENCE}`,
          )
          .map(deserializeRow),
      );
    },

    async listByRecipient(recipientId: string): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      return database.read((sql) => recipientRows(sql, recipientId).map(deserializeRow));
    },

    async enqueue(input: EnqueueStoreInput): Promise<EnqueueStoreResult> {
      assertValidRecipientId(input.recipientId);
      if (!input.id) {
        throw new Error("Queued message id must be non-empty");
      }
      if (!input.enqueuedAt) {
        throw new Error("Queued message enqueuedAt must be non-empty");
      }
      return database.write((sql) => enqueueInTransaction({ sql, message: input }));
    },

    async markDispatching(
      recipientId: string,
      ids: readonly string[],
      attemptedAt: string,
    ): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return [];
      }
      return database.write((sql) => {
        const rows = recipientRows(sql, recipientId);
        if (!rows.length) return [];
        if (!attemptedAt) throw new Error("attemptedAt must be non-empty");
        const requested = new Set(ids.map(encodeText));
        const transitioned = rows.filter(
          (row) => requested.has(row.id_json) && row.state === "queued",
        );
        for (const row of transitioned) {
          const table = itemTable(row.expected_workspace_id_json !== null);
          sql.run(
            `UPDATE ${table} SET state = 'dispatching', dispatch_attempted_at = ?
             WHERE recipient_id = ? AND id_json = ?`,
            attemptedAt,
            recipientId,
            row.id_json,
          );
          row.state = "dispatching";
          row.dispatch_attempted_at = attemptedAt;
        }
        return transitioned.map(deserializeRow);
      });
    },

    async markSteering(recipientId, ids) {
      assertValidRecipientId(recipientId);
      database.write((sql) => {
        const rows = new Map(recipientRows(sql, recipientId).map((row) => [row.id_json, row]));
        for (const id of ids) {
          const key = encodeText(id);
          const row = rows.get(key);
          if (row?.state !== "dispatching") throw new Error("Cursor steer no longer dispatching");
          const table = itemTable(row.expected_workspace_id_json !== null);
          sql.run(
            `UPDATE ${table} SET uncertain_steer = 1 WHERE recipient_id = ? AND id_json = ?`,
            recipientId,
            key,
          );
        }
      });
    },

    async revertDispatching(
      recipientId: string,
      ids: readonly string[],
      uncertainSteer = false,
    ): Promise<void> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return;
      }
      database.write((sql) => {
        for (const table of ITEM_TABLES) {
          for (const id of new Set(ids)) {
            sql.run(
              `UPDATE ${table} ` +
                "SET state = 'queued', dispatch_attempted_at = NULL, " +
                (uncertainSteer
                  ? "uncertain_steer = 1, held = 1, urgency = NULL "
                  : "uncertain_steer = 0 ") +
                "WHERE recipient_id = ? AND id_json = ? AND state = 'dispatching'",
              recipientId,
              encodeText(id),
            );
          }
        }
      });
    },

    async markHeld(recipientId: string): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        for (const table of ITEM_TABLES) {
          sql.run(
            `UPDATE ${table} SET held = 1, urgency = NULL
             WHERE recipient_id = ? AND (held = 0 OR urgency IS NOT NULL)`,
            recipientId,
          );
        }
        return recipientRows(sql, recipientId).map(deserializeRow);
      });
    },

    async clearHeld(recipientId: string): Promise<void> {
      assertValidRecipientId(recipientId);
      database.write((sql) => {
        for (const table of ITEM_TABLES) {
          sql.run(`UPDATE ${table} SET held = 0 WHERE recipient_id = ? AND held = 1`, recipientId);
        }
      });
    },

    async clearUrgency(recipientId: string, ids: readonly string[]): Promise<void> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return;
      }
      database.write((sql) => {
        for (const table of ITEM_TABLES) {
          for (const id of new Set(ids)) {
            sql.run(
              `UPDATE ${table} ` +
                "SET urgency = NULL " +
                "WHERE recipient_id = ? AND id_json = ? AND urgency IS NOT NULL",
              recipientId,
              encodeText(id),
            );
          }
        }
      });
    },

    async promote(
      recipientId: string,
      targetId: string,
      urgency: QueuedMessageUrgency,
    ): Promise<PromoteStoreResult> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        const rows = recipientRows(sql, recipientId);
        const targetIdJson = encodeText(targetId);
        const targetIndex = rows.findIndex((row) => row.id_json === targetIdJson);
        const target = rows[targetIndex];
        if (!target) return { status: "not_found" };
        if (target.state === "dispatching") return { status: "already_dispatching" };

        // Release the ordered prefix across both tables. A dispatch in flight remains untouched.
        const promoted = rows
          .slice(0, targetIndex + 1)
          .filter((row) => row.state === "queued" && (!row.uncertain_steer || row === target));
        for (const row of promoted) {
          const table = itemTable(row.expected_workspace_id_json !== null);
          sql.run(
            `UPDATE ${table} SET held = 0, uncertain_steer = 0, urgency = ? WHERE recipient_id = ? AND id_json = ?`,
            urgency,
            recipientId,
            row.id_json,
          );
          row.held = 0;
          row.urgency = urgency;
          row.uncertain_steer = 0;
        }
        return {
          status: "promoted",
          promoted: promoted.map(deserializeRow).map(cloneQueuedMessage),
          items: rows.map(deserializeRow),
        };
      });
    },

    async withdraw(recipientId: string, id: string): Promise<WithdrawStoreResult> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        const candidate = findItem(sql, recipientId, id);
        if (!candidate) {
          return { status: "not_found" };
        }
        if (candidate.state === "dispatching") {
          return { status: "already_dispatching" };
        }
        const table = itemTable(candidate.expected_workspace_id_json !== null);
        sql.run(
          `DELETE FROM ${table} WHERE recipient_id = ? AND id_json = ?`,
          recipientId,
          candidate.id_json,
        );
        return { status: "withdrawn", item: deserializeRow(candidate) };
      });
    },

    async remove(recipientId: string, ids: readonly string[]): Promise<void> {
      assertValidRecipientId(recipientId);
      if (ids.length === 0) {
        return;
      }
      database.write((sql) => {
        for (const table of ITEM_TABLES) {
          for (const id of new Set(ids)) {
            sql.run(
              `DELETE FROM ${table} WHERE recipient_id = ? AND id_json = ?`,
              recipientId,
              encodeText(id),
            );
          }
        }
      });
    },

    async clearRecipient(recipientId: string): Promise<PersistedQueuedMessage[]> {
      assertValidRecipientId(recipientId);
      return database.write((sql) => {
        const rows = recipientRows(sql, recipientId);
        if (!rows.length) return [];
        for (const table of ITEM_TABLES) {
          sql.run(`DELETE FROM ${table} WHERE recipient_id = ?`, recipientId);
        }
        return rows.map(deserializeRow);
      });
    },
  };
}
